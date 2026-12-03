import { applicability, isInput, locatedFields } from './logic';
import { checkValue, isAnswered } from './validate';
import type { Answers, EvalContext, FormSchema } from './types';

/*
 * Progress of an application, from valid stored answers of the fields that apply (decorative, system, hidden and inactive
 * fields never count). Completion is not submission: a draft can be 100 % and still not submitted.
 *
 *  - A page's status: not_started (nothing answered), in_progress, complete (every required field that applies answered;
 *    a page without required fields is complete once anything on it is answered, or when it has no input at all).
 *  - percent = answered required fields / required fields of the pages that apply. With no required field at all: answered
 *    fields / fields that apply; with no field that applies: 100.
 */
export type PageStatus = 'not_started' | 'in_progress' | 'complete';

export interface PageProgress {
  id: string;
  title: string;
  status: PageStatus;
  required: number;
  answeredRequired: number;
  fields: number;
  answered: number;
}

export interface Progress {
  percent: number;
  answered: number;
  pages: PageProgress[];
}

export function progressOf(schema: FormSchema, stored: Answers, ctx: EvalContext): Progress {
  const app = applicability(schema, stored, ctx);
  const answers = app.effective;
  const pages = new Map<string, PageProgress>();
  for (const page of schema.pages)
    if (app.pages.get(page.id))
      pages.set(page.id, { id: page.id, title: page.title, status: 'not_started', required: 0, answeredRequired: 0, fields: 0, answered: 0 });

  for (const { field, page } of locatedFields(schema)) {
    const p = pages.get(page.id);
    const state = app.fields.get(field.key);
    if (!p || !state?.applies || !isInput(field) || field.readOnly) continue;
    const value = answers[field.key];
    const valid = isAnswered(field, value) && !checkValue(field, value, { ...ctx, stored: value, answers }).error;
    p.fields++;
    if (valid) p.answered++;
    if (state.required) {
      p.required++;
      if (valid) p.answeredRequired++;
    }
  }

  let required = 0;
  let answeredRequired = 0;
  let total = 0;
  let answered = 0;
  for (const p of pages.values()) {
    required += p.required;
    answeredRequired += p.answeredRequired;
    total += p.fields;
    answered += p.answered;
    if (p.fields === 0) p.status = 'complete';
    else if (p.answered === 0) p.status = 'not_started';
    else if (p.answeredRequired === p.required) p.status = 'complete';
    else p.status = 'in_progress';
  }
  const percent = required > 0 ? (answeredRequired / required) * 100 : total > 0 ? (answered / total) * 100 : 100;
  return { percent: Math.floor(percent), answered, pages: [...pages.values()] };
}
