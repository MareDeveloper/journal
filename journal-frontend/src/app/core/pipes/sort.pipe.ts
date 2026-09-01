import { Pipe, PipeTransform } from '@angular/core';

/**
 * Simple orderBy pipe for Angular.
 *
 * Usage:  *ngFor="let item of list | orderBy:'createdAt':false"
 *   - field: the property to sort by (or '.' nested path, e.g. 'meta.winRate')
 *   - desc:  true = descending, false/undefined = ascending
 *
 * Sorts a copy and never mutates the input array.
 */
@Pipe({
  name: 'orderBy',
  standalone: true,
})
export class SortPipe implements PipeTransform {
  transform(
    value: any[] | null | undefined,
    field: string = 'createdAt',
    desc: boolean = false,
    sortType?: 'string' | 'number' | 'auto'
  ): any[] {
    if (!Array.isArray(value) || value.length === 0) return value ?? [];

    const array = [...value];
    const resolvedType = sortType || 'auto';

    const getValue = (item: any, path: string): any => {
      if (!path) return item;
      return path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), item);
    };

    array.sort((a, b) => {
      let va = getValue(a, field);
      let vb = getValue(b, field);

      // Default to timestamp/number if fields are missing but createdAt exists.
      if (va == null && a && a.createdAt != null) va = a.createdAt;
      if (vb == null && b && b.createdAt != null) vb = b.createdAt;

      // Choose comparison type.
      const type =
        resolvedType === 'auto'
          ? typeof va === 'number' || (va != null && !isNaN(Number(va)))
            ? 'number'
            : 'string'
          : resolvedType;

      let comparison = 0;
      if (type === 'number') {
        const na = va == null ? Number.NEGATIVE_INFINITY : Number(va) || 0;
        const nb = vb == null ? Number.NEGATIVE_INFINITY : Number(vb) || 0;
        comparison = na === nb ? 0 : na < nb ? -1 : 1;
      } else {
        const sa = va == null ? '' : String(va).toLowerCase();
        const sb = vb == null ? '' : String(vb).toLowerCase();
        comparison = sa === sb ? 0 : sa < sb ? -1 : 1;
      }

      return desc ? -comparison : comparison;
    });

    return array;
  }
}
