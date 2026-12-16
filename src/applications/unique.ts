import { lockKey, one, type Db } from '../db/pool';
import { locatedFields, type Answers, type FieldDef, type FormSchema } from '../engine';

/* An answer as the uniqueness check compares it: trimmed, case ignored. */
export const normalisedUnique = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : String(v));

export interface TakenAnswer {
  field: FieldDef;
  /* The number of the submitted application that has the value already. */
  takenBy: string | null;
}

/*
 * The answers of an application marked unique (in its form or in its project) that another submitted application already
 * has. Applications in the trash do not count, so their values can be used again; restoring one is refused while its value
 * is taken. Each value stays locked until the transaction ends, so two applications cannot take it at the same moment.
 */
export async function takenUniqueAnswers(
  db: Db,
  app: { id: string; projectId: string; formId: string },
  schema: FormSchema,
  answers: Answers,
  skip: (key: string) => boolean = () => false,
): Promise<TakenAnswer[]> {
  const taken: TakenAnswer[] = [];
  for (const { field } of locatedFields(schema)) {
    const scope = field.validation?.unique;
    const value = answers[field.key];
    if (!scope || value === undefined || value === null || value === '' || skip(field.key)) continue;
    const norm = normalisedUnique(value);
    const formId = scope === 'form' ? app.formId : null;
    await lockKey(db, `unique:${app.projectId}:${formId ?? '*'}:${field.key}:${norm}`);
    const other = await one<{ number: string | null }>(
      `SELECT application_number AS number FROM applications
       WHERE project_id = $1 AND status = 'SUBMITTED' AND deleted_at IS NULL AND id <> $2 AND ($3::uuid IS NULL OR form_id = $3)
         AND lower(answers ->> $4) = $5 LIMIT 1`,
      [app.projectId, app.id, formId, field.key, norm],
      db,
    );
    if (other) taken.push({ field, takenBy: other.number });
  }
  return taken;
}
