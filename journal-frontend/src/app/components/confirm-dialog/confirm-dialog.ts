import { Component, EventEmitter, Output, Input, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  confirmClass?: 'danger' | 'primary';
}

@Component({
  selector: 'confirm-dialog',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './confirm-dialog.html',
  styleUrl: './confirm-dialog.scss',
})
export class ConfirmDialog {
  @Input() visible = false;
  @Input() title = 'Confirm';
  @Input() message = 'Are you sure?';
  @Input() confirmText = 'Yes';
  @Input() cancelText = 'Cancel';
  @Input() confirmClass: 'danger' | 'primary' = 'danger';

  @Output() confirm = new EventEmitter<void>();
  @Output() cancel = new EventEmitter<void>();

  constructor(private cdr: ChangeDetectorRef) {}

  open(options?: Partial<ConfirmDialogOptions>) {
    if (options) {
      if (options.title) this.title = options.title;
      if (options.message) this.message = options.message;
      if (options.confirmText) this.confirmText = options.confirmText;
      if (options.cancelText) this.cancelText = options.cancelText;
      if (options.confirmClass) this.confirmClass = options.confirmClass;
    }
    this.visible = true;
    this.cdr.detectChanges();
  }

  close() {
    this.visible = false;
    this.cdr.detectChanges();
  }

  onConfirm() {
    this.visible = false;
    this.confirm.emit();
    this.cdr.detectChanges();
  }

  onCancel() {
    this.visible = false;
    this.cancel.emit();
    this.cdr.detectChanges();
  }
}
