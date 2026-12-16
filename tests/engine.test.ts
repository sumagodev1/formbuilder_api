import { describe, expect, it } from 'vitest';
import { applicability, calculate, checkAnswers, evaluate, invalidPatterns, patternProblem, progressOf, type FormSchema } from '../src/engine';
import { formSchemaSchema, schemaIssues, type CheckEnv } from '../src/forms/schema-check';

const env = (): CheckEnv => ({ masterLists: new Map(), publishedKeys: new Map() });
const ctx = { today: '2026-11-28' };

const schema: FormSchema = {
  schemaVersion: 1,
  pages: [
    {
      id: 'p1',
      title: 'About you',
      sections: [
        {
          id: 's1',
          fields: [
            { id: 'a', key: 'name', type: 'text', label: 'Name', required: true, validation: { minLength: 2, maxLength: 20 } },
            { id: 'b', key: 'dob', type: 'date', label: 'Date of birth', required: true, validation: { notFuture: true } },
            { id: 'c', key: 'age', type: 'calculated', label: 'Age', calc: { op: 'age', field: 'dob' } },
            { id: 'd', key: 'disabled', type: 'radio', label: 'Disability', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
            { id: 'e', key: 'disability_kind', type: 'text', label: 'Kind', requiredWhen: { field: 'disabled', op: 'eq', value: 'yes' }, visibleWhen: { field: 'disabled', op: 'eq', value: 'yes' } },
            { id: 'f', key: 'cert', type: 'text', label: 'Certificate no.', visibleWhen: { field: 'disability_kind', op: 'notEmpty' } },
            { id: 'g', key: 'start', type: 'date', label: 'Start' },
            { id: 'h', key: 'end', type: 'date', label: 'End', validation: { compare: [{ op: 'gt', field: 'start' }] } },
          ],
        },
      ],
    },
    {
      id: 'p2',
      title: 'Extra',
      visibleWhen: { field: 'age', op: 'gte', value: 18 },
      sections: [{ id: 's2', fields: [{ id: 'i', key: 'job', type: 'text', label: 'Current job', required: true }] }],
    },
  ],
  eligibility: [{ id: 'el', when: { field: 'age', op: 'lt', value: 16 }, message: 'You must be at least 16 years old' }],
};

describe('conditions', () => {
  it('evaluates comparisons and groups', () => {
    const a = { x: 5, y: 'java', z: ['a', 'b'] };
    expect(evaluate({ field: 'x', op: 'gte', value: 5 }, a)).toBe(true);
    expect(evaluate({ field: 'x', op: 'lt', value: 5 }, a)).toBe(false);
    expect(evaluate({ all: [{ field: 'y', op: 'eq', value: 'java' }, { field: 'z', op: 'contains', value: 'b' }] }, a)).toBe(true);
    expect(evaluate({ any: [{ field: 'y', op: 'in', value: ['c', 'd'] }, { not: { field: 'missing', op: 'notEmpty' } }] }, a)).toBe(true);
    expect(evaluate({ field: 'missing', op: 'eq', value: 'x' }, a)).toBe(false);
  });

  it('collapses chains: a hidden field never shows the fields that depend on it', () => {
    const answers = { disabled: 'no', disability_kind: 'visual', cert: 'C-1' };
    const app = applicability(schema, answers, ctx);
    expect(app.fields.get('disability_kind')!.applies).toBe(false);
    expect(app.fields.get('cert')!.applies).toBe(false);
    expect(app.effective).toEqual({ disabled: 'no' });
  });

  it('computes calculations and uses them for page visibility', () => {
    expect(calculate({ op: 'sum', args: [{ field: 'a' }, { const: 2 }] }, { a: 3 }, ctx)).toBe(5);
    expect(calculate({ op: 'divide', args: [{ field: 'a' }, { const: 0 }] }, { a: 3 }, ctx)).toBeNull();
    const adult = applicability(schema, { dob: '2000-01-01' }, ctx);
    expect(adult.effective.age).toBe(26);
    expect(adult.pages.get('p2')).toBe(true);
    const child = applicability(schema, { dob: '2015-01-01' }, ctx);
    expect(child.pages.get('p2')).toBe(false);
  });
});

describe('answers', () => {
  it('checks formats on autosave and keeps only valid values', () => {
    const r = checkAnswers(schema, { name: 'A', dob: '2030-01-01', disabled: 'maybe', start: '2026-01-01' }, { ctx, scope: { kind: 'patch' } });
    expect(r.errors.name).toMatch(/at least 2/);
    expect(r.errors.dob).toMatch(/future/);
    expect(r.errors.disabled).toMatch(/valid/);
    expect(r.answers).toEqual({ start: '2026-01-01' });
  });

  it('reports unknown fields instead of storing them', () => {
    const r = checkAnswers(schema, { name: 'Asha', hacked: 'x', age: 99 }, { ctx, scope: { kind: 'patch' } });
    expect(r.unknown).toEqual(['hacked']);
    /* A calculated field is never taken from the input. */
    expect(r.answers.age).toBeUndefined();
  });

  it('requires what applies, compares across fields and applies eligibility at submission', () => {
    const r = checkAnswers(schema, {}, { ctx, stored: { name: 'Asha', dob: '2000-02-02', disabled: 'yes', start: '2026-05-01', end: '2026-04-01' }, scope: { kind: 'all' } });
    expect(r.errors.disability_kind).toMatch(/required/);
    expect(r.errors.end).toMatch(/after/);
    expect(r.errors.job).toMatch(/required/);
    const young = checkAnswers(schema, {}, { ctx, stored: { name: 'Ravi', dob: '2014-01-01' }, scope: { kind: 'all' } });
    expect(young.errors._eligibility).toBe('You must be at least 16 years old');
  });

  it('progress counts valid applicable required fields only, and treats zero required fields consistently', () => {
    const p = progressOf(schema, { name: 'Asha', dob: '2015-01-01' }, ctx);
    expect(p.percent).toBe(100);
    expect(p.pages.map((x) => x.id)).toEqual(['p1']);
    const adult = progressOf(schema, { name: 'Asha', dob: '2000-01-01' }, ctx);
    expect(adult.percent).toBe(66);
    const optional: FormSchema = { schemaVersion: 1, pages: [{ id: 'p', title: 'P', sections: [{ id: 's', fields: [{ id: 'x', key: 'x', type: 'text', label: 'X' }] }] }] };
    expect(progressOf(optional, {}, ctx).percent).toBe(0);
    expect(progressOf(optional, { x: 'y' }, ctx).percent).toBe(100);
    const decorative: FormSchema = { schemaVersion: 1, pages: [{ id: 'p', title: 'P', sections: [{ id: 's', fields: [{ id: 'h', key: 'h', type: 'heading', label: 'Hi' }] }] }] };
    expect(progressOf(decorative, {}, ctx).percent).toBe(100);
  });

  it('validates repeating groups, multi-choice and files strictly', () => {
    const s: FormSchema = {
      schemaVersion: 1,
      pages: [
        {
          id: 'p',
          title: 'P',
          sections: [
            {
              id: 's',
              fields: [
                { id: 'r', key: 'edu', type: 'repeater', label: 'Education', repeater: { fields: [{ id: 'c1', key: 'degree', type: 'text', label: 'Degree', required: true }, { id: 'c2', key: 'year', type: 'number', label: 'Year', validation: { min: 1950 } }], maxItems: 2 } },
                { id: 'm', key: 'skills', type: 'checkboxes', label: 'Skills', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], validation: { maxSelected: 1 } },
                { id: 'f', key: 'cv', type: 'file', label: 'CV' },
              ],
            },
          ],
        },
      ],
    };
    const r = checkAnswers(s, { edu: [{ degree: 'BSc', year: 1900 }], skills: ['a', 'b'], cv: ['not-an-id'] }, { ctx, scope: { kind: 'patch' } });
    expect(r.errors.edu).toMatch(/at least 1950/);
    expect(r.errors.skills).toMatch(/at most 1/);
    expect(r.errors.cv).toBeDefined();
    const extra = checkAnswers(s, { edu: [{ degree: 'BSc', evil: 1 }] }, { ctx, scope: { kind: 'patch' } });
    expect(extra.errors.edu).toMatch(/unknown field/);
  });

  it('rejects an inactive option for a new answer but keeps it when unchanged', () => {
    const s: FormSchema = { schemaVersion: 1, pages: [{ id: 'p', title: 'P', sections: [{ id: 's', fields: [{ id: 'x', key: 'tech', type: 'select', label: 'Tech', options: [{ value: 'old', label: 'Old', active: false }, { value: 'new', label: 'New' }] }] }] }] };
    expect(checkAnswers(s, { tech: 'old' }, { ctx, scope: { kind: 'patch' } }).errors.tech).toBeDefined();
    expect(checkAnswers(s, { tech: 'old' }, { ctx, stored: { tech: 'old' }, scope: { kind: 'patch' } }).errors.tech).toBeUndefined();
  });
});

describe('schema checks', () => {
  it('accepts a valid schema', () => {
    expect(formSchemaSchema.safeParse(schema).success).toBe(true);
    expect(schemaIssues(schema, env())).toEqual([]);
  });

  it('refuses unknown properties and arbitrary code', () => {
    const bad = { ...schema, pages: [{ ...schema.pages[0], onSubmit: 'fetch("x")' }] };
    expect(formSchemaSchema.safeParse(bad).success).toBe(false);
    const js = { schemaVersion: 1, pages: [{ id: 'p', title: 'P', sections: [{ id: 's', fields: [{ id: 'x', key: 'x', type: 'text', label: 'X', validation: { custom: 'function(){}' } }] }] }] };
    expect(formSchemaSchema.safeParse(js).success).toBe(false);
  });

  it('finds broken references, cycles, unsafe patterns and key type changes', () => {
    const s: FormSchema = {
      schemaVersion: 1,
      pages: [
        {
          id: 'p',
          title: 'P',
          sections: [
            {
              id: 's',
              fields: [
                { id: 'a', key: 'a', type: 'text', label: 'A', visibleWhen: { field: 'b', op: 'notEmpty' } },
                { id: 'b', key: 'b', type: 'text', label: 'B', visibleWhen: { field: 'a', op: 'notEmpty' } },
                { id: 'c', key: 'c', type: 'text', label: 'C', visibleWhen: { field: 'ghost', op: 'eq', value: 1 }, validation: { pattern: '(a+)+$' } },
                { id: 'd', key: 'd', type: 'select', label: 'D' },
                { id: 'e', key: 'email', type: 'number', label: 'E' },
              ],
            },
          ],
        },
      ],
    };
    const issues = schemaIssues(s, { masterLists: new Map(), publishedKeys: new Map([['email', 'email']]) }).map((i) => i.message);
    expect(issues.some((m) => /Circular dependency/.test(m))).toBe(true);
    expect(issues.some((m) => /unknown field "ghost"/.test(m))).toBe(true);
    expect(issues.some((m) => /Nested repetition/.test(m))).toBe(true);
    expect(issues.some((m) => /add at least one option/.test(m))).toBe(true);
    expect(issues.some((m) => /was a email field/.test(m))).toBe(true);
  });

  it('accepts bounded patterns and refuses dangerous ones', () => {
    expect(patternProblem('[A-Z]{5}[0-9]{4}[A-Z]')).toBeNull();
    expect(patternProblem('\\d{3}(-\\d{4})?')).toBeNull();
    expect(patternProblem('(a|aa)*')).toMatch(/Nested/);
    expect(patternProblem('(x+x+)+y')).toMatch(/Nested/);
    expect(patternProblem('(a)\\1')).toMatch(/Back-references/);
    expect(patternProblem('a+b+c+d+')).toMatch(/three/);
    expect(patternProblem('[')).toMatch(/not a valid/);
  });
});

describe('phone and number checks', () => {
  const one = (field: FormSchema['pages'][number]['sections'][number]['fields'][number]): FormSchema => ({ schemaVersion: 1, pages: [{ id: 'p', title: 'P', sections: [{ id: 's', fields: [field] }] }] });
  const errorOf = (s: FormSchema, value: unknown) => checkAnswers(s, { x: value }, { ctx, scope: { kind: 'all' } }).errors.x;

  it('a phone field with 10 digits as both limits takes exactly 10 digits, written any usual way', () => {
    const s = one({ id: 'a', key: 'x', type: 'phone', label: 'Mobile', validation: { minLength: 10, maxLength: 10 } });
    expect(errorOf(s, '9876543210')).toBeUndefined();
    expect(errorOf(s, '98765 43210')).toBeUndefined();
    expect(errorOf(s, '98765-43210')).toBeUndefined();
    expect(errorOf(s, '987654321')).toBe('Mobile must have exactly 10 digits');
    expect(errorOf(s, '997787677999')).toBe('Mobile must have exactly 10 digits');
    expect(errorOf(s, '98765abcde')).toBe('Mobile must be a valid phone number (digits only, 7 to 15)');
    const range = one({ id: 'a', key: 'x', type: 'phone', label: 'Mobile', validation: { minLength: 10, maxLength: 12 } });
    expect(errorOf(range, '+91 98765 43210')).toBeUndefined();
    expect(errorOf(range, '987654321')).toBe('Mobile must have at least 10 digits');
    expect(errorOf(range, '9198765432100')).toBe('Mobile must have at most 12 digits');
  });

  it('a number field compares the value: "largest value 10" refuses a 10-digit number', () => {
    const s = one({ id: 'a', key: 'x', type: 'number', label: 'Phone no', validation: { max: 10 } });
    expect(errorOf(s, 9977876779)).toBe('Phone no must be at most 10');
    expect(errorOf(s, 7)).toBeUndefined();
  });

  it('an answer that is not valid is never kept, and leaves a stored one as it was', () => {
    const s = one({ id: 'a', key: 'x', type: 'phone', label: 'Mobile', validation: { minLength: 10, maxLength: 10 } });
    const fresh = checkAnswers(s, { x: '123' }, { ctx, scope: { kind: 'patch' } });
    expect(fresh.answers.x).toBeUndefined();
    expect(fresh.errors.x).toBeDefined();
    const kept = checkAnswers(s, { x: '123' }, { ctx, stored: { x: '9876543210' }, scope: { kind: 'patch' } });
    expect(kept.answers.x).toBe('9876543210');
  });

  it('phone limits that no phone number can meet are refused when the form is saved', () => {
    const s = one({ id: 'a', key: 'x', type: 'phone', label: 'Mobile', validation: { minLength: 16 } });
    expect(schemaIssues(s, env()).map((i) => i.message)).toContain('"Mobile": a phone number has 7 to 15 digits');
    expect(schemaIssues(one({ id: 'a', key: 'x', type: 'phone', label: 'Mobile', validation: { minLength: 10, maxLength: 10 } }), env())).toEqual([]);
  });

  it('a number field checks its pattern against the number as saved, with its own message', () => {
    const s = one({ id: 'a', key: 'x', type: 'number', label: 'PIN code', validation: { pattern: '[1-9][0-9]{5}', patternMessage: 'Enter a 6-digit PIN code' } });
    expect(errorOf(s, 422001)).toBeUndefined();
    expect(errorOf(s, '422001')).toBeUndefined();
    expect(errorOf(s, 42200)).toBe('Enter a 6-digit PIN code');
    expect(errorOf(s, '022001')).toBe('Enter a 6-digit PIN code');
    const plain = one({ id: 'a', key: 'x', type: 'number', label: 'Amount', validation: { pattern: '[0-9]+(\\.[0-9])?' } });
    expect(errorOf(plain, 12.5)).toBeUndefined();
    expect(errorOf(plain, '12.50')).toBeUndefined();
    expect(errorOf(plain, 12.25)).toBe('Amount is not in the expected format');
    expect(errorOf(one({ id: 'a', key: 'x', type: 'number', label: 'Amount' }), 12.25)).toBeUndefined();
    /* A rating never had a pattern to check. */
    expect(errorOf(one({ id: 'a', key: 'x', type: 'rating', label: 'Rating', validation: { pattern: '9' } }), 3)).toBeUndefined();
  });
});

describe('invalid patterns', () => {
  it('lists the patterns that cannot be used, fields of repeating groups included; an empty pattern is no pattern', () => {
    const s: FormSchema = {
      schemaVersion: 1,
      pages: [
        { id: 'p1', title: 'P1', sections: [{ id: 's1', fields: [
          { id: 'a', key: 'a', type: 'text', label: 'A', validation: { pattern: '[A-Z]{3}' } },
          { id: 'b', key: 'b', type: 'number', label: 'B', validation: { pattern: '(1+)+' } },
          { id: 'c', key: 'c', type: 'email', label: 'C', validation: { pattern: '' } },
        ] }] },
        { id: 'p2', title: 'P2', sections: [{ id: 's2', fields: [
          { id: 'd', key: 'd', type: 'date', label: 'D', validation: { pattern: '[' } },
          { id: 'g', key: 'g', type: 'repeater', label: 'G', repeater: { fields: [
            { id: 'g1', key: 'ok', type: 'phone', label: 'Ok', validation: { pattern: '[0-9]{10}' } },
            { id: 'g2', key: 'code', type: 'text', label: 'Code', validation: { pattern: '[A-Z' } },
          ] } },
        ] }] },
      ],
    };
    expect(invalidPatterns(s).map((f) => ({ path: f.path, field: f.field.key, group: f.group?.key ?? null }))).toEqual([
      { path: 'fields.b.validation.pattern', field: 'b', group: null },
      { path: 'fields.g.repeater.fields.1.validation.pattern', field: 'code', group: 'g' },
    ]);
    expect(invalidPatterns(s)[0]!.problem).toMatch(/Nested repetition/);
    expect(invalidPatterns(s)[1]!.problem).toBe('Pattern is not a valid regular expression');
  });
});
