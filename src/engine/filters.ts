/*
 * The filters of the applications listing: which fields have one, and how each appears. A project chooses the filters of a
 * form and, for each, one of the types its field suits (a dropdown of the values received, a text box, a range...).
 */
export const FILTER_TYPES = ['option', 'multi', 'text', 'range', 'date', 'presence', 'status'] as const;
export type FilterType = (typeof FILTER_TYPES)[number];

export const FILTER_TYPE_LABELS: Record<FilterType, string> = {
  option: 'Dropdown (one value)',
  multi: 'Dropdown (several values)',
  text: 'Text box (contains)',
  range: 'Number range (from – to)',
  date: 'Date range (from – to)',
  presence: 'Answered / not answered',
  status: 'Application status',
};

/* The columns of the system that can be filtered. */
const SYSTEM_FILTERS: Record<string, FilterType[]> = {
  '@stage': ['status'],
  '@submitted': ['date'],
  '@created': ['date'],
  '@updated': ['date'],
  '@progress': ['range'],
  '@review': ['option', 'multi'],
};

/*
 * The filter types a field may have, the usual one first; none when it cannot be filtered. Choices are filtered by their
 * values (a text box would search stored codes, not the labels people read), so they are offered as dropdowns.
 */
export function filterTypesFor(key: string, type: string): FilterType[] {
  if (key.startsWith('@')) return SYSTEM_FILTERS[key] ?? [];
  switch (type) {
    case 'select':
    case 'radio':
    case 'checkboxes':
    case 'multiselect':
      return ['option', 'multi', 'presence'];
    case 'checkbox':
      return ['option', 'presence'];
    case 'rating':
      return ['option', 'multi', 'range', 'presence'];
    case 'number':
    case 'calculated':
      return ['range', 'option', 'text', 'presence'];
    case 'date':
      return ['date', 'option', 'presence'];
    case 'datetime':
      return ['date', 'presence'];
    case 'text':
    case 'textarea':
    case 'email':
    case 'phone':
    case 'url':
    case 'time':
    case 'generated_id':
      return ['text', 'option', 'multi', 'presence'];
    case 'file':
    case 'image':
    case 'signature':
    case 'location':
    case 'repeater':
      return ['presence'];
    default:
      return [];
  }
}
