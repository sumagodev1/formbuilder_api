/*
 * The canonical form schema of one form version (pages → sections → fields → options/rules) and the answer values.
 *
 * This folder (src/engine) is shared by the backend and the frontend: it has no imports outside itself and no Node or DOM
 * APIs. The backend is the source of truth; `npm run engine:sync` copies it to ipp_frontend/src/engine, and
 * `npm run engine:check` fails when the two differ. Every rule is declarative data: nothing an administrator writes is
 * ever executed as code.
 */

export const SCHEMA_VERSION = 1;

export const FIELD_TYPES = [
  'text',
  'textarea',
  'number',
  'email',
  'phone',
  'date',
  'time',
  'datetime',
  'select',
  'radio',
  'checkbox',
  'checkboxes',
  'multiselect',
  'url',
  'rating',
  'file',
  'image',
  'signature',
  'location',
  'repeater',
  'calculated',
  'generated_id',
  'heading',
  'paragraph',
  'divider',
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/* Shown only: no answer. */
export const DECORATIVE_TYPES: readonly FieldType[] = ['heading', 'paragraph', 'divider'];
/* Filled by the system, never by the candidate. */
export const SYSTEM_TYPES: readonly FieldType[] = ['calculated', 'generated_id'];
export const CHOICE_TYPES: readonly FieldType[] = ['select', 'radio', 'checkboxes', 'multiselect'];
export const MULTI_CHOICE_TYPES: readonly FieldType[] = ['checkboxes', 'multiselect'];
export const FILE_TYPES: readonly FieldType[] = ['file', 'image', 'signature'];
/* The types a repeating group may contain. */
export const REPEATER_CHILD_TYPES: readonly FieldType[] = [
  'text',
  'textarea',
  'number',
  'email',
  'phone',
  'date',
  'time',
  'select',
  'radio',
  'checkbox',
  'url',
];

export const UPLOAD_KINDS = ['pdf', 'jpg', 'png', 'webp', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'txt'] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];

export type Scalar = string | number | boolean;

export const CONDITION_OPS = [
  'eq',
  'neq',
  'in',
  'notIn',
  'gt',
  'gte',
  'lt',
  'lte',
  'empty',
  'notEmpty',
  'contains',
  'notContains',
] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];

export interface Comparison {
  field: string;
  op: ConditionOp;
  value?: Scalar | Scalar[];
}
export type Condition = { all: Condition[] } | { any: Condition[] } | { not: Condition } | Comparison;

export type Operand = { field: string } | { const: number | string } | CalcExpr;
export type CalcExpr =
  | { op: 'sum' | 'subtract' | 'multiply' | 'divide' | 'min' | 'max' | 'avg'; args: Operand[]; decimals?: number }
  | { op: 'round'; args: [Operand]; decimals?: number }
  | { op: 'age'; field: string }
  | { op: 'dateDiff'; from: Operand; to: Operand; unit: 'days' | 'years' }
  | { op: 'count'; field: string }
  | { op: 'concat'; args: Operand[]; separator?: string };

export interface OptionDef {
  value: string;
  label: string;
  active?: boolean;
}

/* Choices from a master list of the project; with parentField, only the items whose parent is that field's answer. */
export interface MasterSource {
  type: 'master';
  listId: string;
  parentField?: string;
}

export interface CompareRule {
  op: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq';
  field: string;
  message?: string;
}

export interface FieldValidation {
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  decimals?: number;
  /* A regular expression the whole answer must match (checked for safety by isSafePattern). */
  pattern?: string;
  patternMessage?: string;
  minDate?: string;
  maxDate?: string;
  notFuture?: boolean;
  notPast?: boolean;
  minAge?: number;
  maxAge?: number;
  minSelected?: number;
  maxSelected?: number;
  maxFiles?: number;
  maxSizeMb?: number;
  fileTypes?: UploadKind[];
  /* No other submitted application of the form (or of the whole project) may have the same answer. */
  unique?: 'form' | 'project';
  compare?: CompareRule[];
  /* Replaces the generated message of every check of this field. */
  message?: string;
}

export interface FieldFlags {
  /* Masked for staff without applications.view_sensitive (and never searchable by them). */
  sensitive?: boolean;
  /* May be offered as a dashboard column, filter and chart (default yes). */
  listable?: boolean;
  /* May be offered as a search field of the listing (default yes). */
  searchable?: boolean;
  /* May be exported at all (default yes); roles may exclude it further. */
  exportable?: boolean;
}

export interface LocationLevel {
  label: string;
  listId: string;
}

export interface FieldDef {
  /* Stable identifier of the element (independent of label and order). */
  id: string;
  /* Stable answer key: the same key in a later version is the same question. */
  key: string;
  type: FieldType;
  label: string;
  placeholder?: string;
  help?: string;
  /* Text of a heading or a paragraph (safe markdown subset). */
  content?: string;
  required?: boolean;
  requiredWhen?: Condition;
  visibleWhen?: Condition;
  defaultValue?: AnswerValue;
  readOnly?: boolean;
  /* false = not asked in this version (its historical answers stay). */
  active?: boolean;
  width?: 'full' | 'half' | 'third';
  options?: OptionDef[];
  optionsSource?: MasterSource;
  searchable?: boolean;
  multiple?: boolean;
  validation?: FieldValidation;
  calc?: CalcExpr;
  repeater?: { fields: FieldDef[]; minItems?: number; maxItems?: number; addLabel?: string };
  location?: { levels: LocationLevel[] };
  rating?: { max: number };
  flags?: FieldFlags;
}

export interface SectionDef {
  id: string;
  title?: string;
  description?: string;
  visibleWhen?: Condition;
  fields: FieldDef[];
}

export interface PageDef {
  id: string;
  title: string;
  description?: string;
  visibleWhen?: Condition;
  sections: SectionDef[];
}

export interface EligibilityRule {
  id: string;
  /* When this is true the candidate is not eligible. */
  when: Condition;
  message: string;
}

export interface FormSchema {
  schemaVersion: number;
  pages: PageDef[];
  eligibility?: EligibilityRule[];
}

/* Answer values as stored (JSON). */
export type AnswerValue =
  | string
  | number
  | boolean
  | null
  | string[]
  | Record<string, string | number | boolean | null>[];
export type Answers = Record<string, AnswerValue>;

/* The items of the project's master lists the schema refers to: listId → items. */
export interface MasterItemRef {
  code: string;
  label: string;
  parentCode: string | null;
  active: boolean;
}
export type MasterData = Record<string, MasterItemRef[]>;

export interface EvalContext {
  /* Today in the form's time zone, YYYY-MM-DD. */
  today: string;
  masters?: MasterData;
}

export const LIMITS = {
  pages: 30,
  sectionsPerPage: 20,
  fields: 300,
  options: 500,
  repeaterFields: 20,
  repeaterItems: 100,
  conditionDepth: 4,
  conditionClauses: 25,
  calcDepth: 3,
  calcArgs: 10,
  eligibilityRules: 20,
  patternLength: 200,
  textMax: 5000,
  labelMax: 300,
  keyMax: 60,
  filesPerField: 10,
  fileMaxMb: 25,
} as const;

export const KEY_RE = /^[a-z][a-z0-9_]{0,59}$/;
export const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
