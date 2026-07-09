import { Component, OnInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ToastService, ToastMessage } from '../../core/services/toast.service';

@Component({
  selector: 'toast-container',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './toast-container.html',
  styleUrl: './toast-container.scss',
})
export class ToastContainer implements OnInit, OnDestroy {
  topRightToasts: ToastMessage[] = [];
  bottomCenterToasts: ToastMessage[] = [];
  private unsub?: () => void;

  constructor(
    private toastService: ToastService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    this.unsub = this.toastService.subscribe((toasts) => {
      this.topRightToasts = toasts.filter(t => t.position === 'top-right');
      this.bottomCenterToasts = toasts.filter(t => t.position === 'bottom-center');
      this.cdr.detectChanges();
    });
  }

  ngOnDestroy() {
    this.unsub?.();
  }

  remove(id: string) {
    this.toastService.remove(id);
  }

  /** Generate a CSS animation delay so toasts stack with slight stagger */
  getDelay(index: number): string {
    return `${index * 0.05}s`;
  }
}
