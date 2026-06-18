import { Pipe, PipeTransform } from '@angular/core';

@Pipe({
  name: 'titleize',
  standalone: true,
})
export class TitleizePipe implements PipeTransform {
  transform(value: string | null | undefined): string {
    if (!value) return '';
    
    // Prvo slovo veliko, ostala mala
    const lowercased = value.toLowerCase();
    return lowercased.charAt(0).toUpperCase() + lowercased.slice(1);
  }
}
