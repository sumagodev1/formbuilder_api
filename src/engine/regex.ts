import { LIMITS, type FieldDef, type FieldType, type FormSchema } from './types';

/*
 * Administrators may give a field a regular expression. JavaScript's engine backtracks, so a pattern such as (a+)+ can
 * take exponential time on a crafted answer. A pattern is accepted only when it is bounded:
 *  - at most LIMITS.patternLength characters, and it compiles;
 *  - no back-references and no look-behind;
 *  - no quantified group that itself contains a quantifier or an alternation (star height 1, no (a|ab)*);
 *  - at most three unbounded quantifiers (* + {n,}) in the whole pattern.
 * It is matched against at most PATTERN_INPUT_MAX characters. The answer is always anchored (^…$).
 */
export const PATTERN_INPUT_MAX = 1000;

export function patternProblem(source: string): string | null {
  if (!source) return 'Pattern is empty';
  if (source.length > LIMITS.patternLength) return `Pattern must be at most ${LIMITS.patternLength} characters`;
  try {
    new RegExp(source, 'u');
  } catch {
    return 'Pattern is not a valid regular expression';
  }
  if (/\\[1-9]|\\k</.test(source)) return 'Back-references are not allowed';
  if (/\(\?<[=!]/.test(source)) return 'Look-behind is not allowed';

  interface Group {
    quantified: boolean;
    alternation: boolean;
  }
  const stack: Group[] = [];
  let unbounded = 0;
  let inClass = false;
  /* What the next quantifier applies to: a closed group (with its inner state), or a single token. */
  let last: Group | 'token' | null = null;
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === '\\') {
      i++;
      last = 'token';
      continue;
    }
    if (inClass) {
      if (c === ']') {
        inClass = false;
        last = 'token';
      }
      continue;
    }
    if (c === '[') {
      inClass = true;
      continue;
    }
    if (c === '(') {
      stack.push({ quantified: false, alternation: false });
      if (source[i + 1] === '?') i += source[i + 2] === '<' ? 3 : 2;
      last = null;
      continue;
    }
    if (c === ')') {
      last = stack.pop() ?? null;
      continue;
    }
    if (c === '|') {
      if (stack.length) stack[stack.length - 1]!.alternation = true;
      last = null;
      continue;
    }
    const quantifier = c === '*' || c === '+' || c === '?' || c === '{';
    if (quantifier) {
      let isUnbounded = c === '*' || c === '+';
      if (c === '{') {
        const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i));
        if (!m) {
          last = 'token';
          continue;
        }
        isUnbounded = m[2] !== undefined && m[3] === '';
        i += m[0].length - 1;
      }
      if (source[i + 1] === '?') i++;
      if (isUnbounded) unbounded++;
      if (last && last !== 'token' && (last.quantified || last.alternation) && c !== '?')
        return 'Nested repetition is not allowed (e.g. (a+)+ or (a|b)*)';
      if (stack.length) stack[stack.length - 1]!.quantified = true;
      last = null;
      continue;
    }
    last = 'token';
  }
  if (unbounded > 3) return 'Use at most three unbounded repetitions (*, +) in a pattern';
  return null;
}

/* The field types whose answer a pattern checks: the text as given, a number as it is saved (12.5, not 12.50). */
export const PATTERN_TYPES: readonly FieldType[] = ['text', 'textarea', 'email', 'phone', 'url', 'number'];

export interface PatternFault {
  /* As in the schema issues: fields.<key>.validation.pattern, or fields.<key>.repeater.fields.<i>.validation.pattern. */
  path: string;
  field: FieldDef;
  /* The repeating group the field belongs to. */
  group?: FieldDef;
  problem: string;
}

/*
 * The patterns of a schema that cannot be used (fields of repeating groups included): a draft with one is not saved, in
 * the builder or by the server. A pattern stays optional (none, or ''); a field of another type ignores its pattern.
 */
export function invalidPatterns(schema: FormSchema): PatternFault[] {
  const out: PatternFault[] = [];
  const check = (field: FieldDef, path: string, group?: FieldDef) => {
    const source = field.validation?.pattern;
    if (!source || !PATTERN_TYPES.includes(field.type)) return;
    const problem = patternProblem(source);
    if (problem) out.push({ path: `${path}.validation.pattern`, field, group, problem });
  };
  for (const page of schema.pages)
    for (const section of page.sections)
      for (const field of section.fields) {
        check(field, `fields.${field.key}`);
        if (field.type === 'repeater') (field.repeater?.fields ?? []).forEach((c, i) => check(c, `fields.${field.key}.repeater.fields.${i}`, field));
      }
  return out;
}

/* Whether the whole value matches a pattern that passed patternProblem. */
export function matchesPattern(source: string, value: string): boolean {
  if (value.length > PATTERN_INPUT_MAX) return false;
  try {
    return new RegExp(`^(?:${source})$`, 'u').test(value);
  } catch {
    return false;
  }
}
