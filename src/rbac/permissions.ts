/*
 * The permission catalogue: every action the workspace implements. Administrators build roles by choosing from it; they
 * never invent actions. The seed writes it into the `permissions` table, and the API refuses any other key.
 * Allow model: a member may do what at least one of their roles allows; everything else is denied.
 */
export interface PermissionDef {
  key: string;
  module: string;
  action: string;
  description: string;
  /* The heading the Super Admin's admin-role matrix shows it under. */
  group: PermissionGroup;
}

/* The headings of the permission matrix (admin roles of the Super Admin). */
export const PERMISSION_GROUPS = [
  { key: 'project', title: 'Project management' },
  { key: 'users', title: 'User management' },
  { key: 'operations', title: 'Project operations' },
  { key: 'security', title: 'Security & administration' },
] as const;
export type PermissionGroup = (typeof PERMISSION_GROUPS)[number]['key'];

const MODULE_GROUP: Record<string, PermissionGroup> = {
  dashboard: 'project',
  forms: 'project',
  progress: 'project',
  masters: 'project',
  branding: 'project',
  dashboard_settings: 'project',
  notifications: 'project',
  settings: 'project',
  users: 'users',
  roles: 'users',
  applications: 'operations',
  documents: 'operations',
  reports: 'operations',
  audit: 'security',
};
/* Members' access and credentials: under Security & administration, whatever their module. */
const SECURITY_KEYS = new Set(['users.deactivate', 'users.reset_password', 'users.sessions', 'users.two_factor']);

const P = (module: string, action: string, description: string): PermissionDef => ({
  key: `${module}.${action}`,
  module,
  action,
  description,
  group: SECURITY_KEYS.has(`${module}.${action}`) ? 'security' : (MODULE_GROUP[module] ?? 'project'),
});

export const PERMISSIONS: readonly PermissionDef[] = [
  P('dashboard', 'view', 'See the project dashboard and its counts'),
  P('forms', 'view', 'See forms, their versions and settings'),
  P('forms', 'create', 'Create and duplicate forms'),
  P('forms', 'edit', 'Edit draft versions, slugs, schedules and form settings'),
  P('forms', 'publish', 'Publish a version, roll back to an earlier version'),
  P('forms', 'activate', 'Pause, close, reopen and archive forms'),
  P('forms', 'delete', 'Delete forms that have no applications'),
  P('applications', 'view', 'See applications and their details'),
  P('applications', 'view_sensitive', 'See answers of fields marked sensitive unmasked'),
  P('applications', 'edit', 'Correct answers of applications'),
  P('applications', 'change_status', 'Change the review status of applications'),
  P('applications', 'assign', 'Assign applications to members'),
  P('applications', 'export', 'Export applications (CSV / Excel)'),
  P('applications', 'delete', 'Move applications to the trash'),
  P('applications', 'restore', 'Restore applications from the trash'),
  P('applications', 'purge', 'Delete applications in the trash permanently'),
  P('documents', 'view', 'Open uploaded documents'),
  P('progress', 'view', 'See form progress and incomplete applications'),
  P('masters', 'view', 'See master data'),
  P('masters', 'create', 'Create master lists and items'),
  P('masters', 'edit', 'Edit, activate and deactivate master data'),
  P('masters', 'delete', 'Delete master data that nothing refers to'),
  P('branding', 'view', 'See branding'),
  P('branding', 'edit', 'Change branding, logos and public texts'),
  P('users', 'view', 'See the members of the project'),
  P('users', 'invite', 'Invite members'),
  P('users', 'edit', 'Change members and their roles'),
  P('users', 'deactivate', 'Deactivate and reactivate members'),
  P('users', 'remove', 'Remove members from the project'),
  P('users', 'reset_password', 'Send members a password reset link'),
  P('users', 'sessions', "See members' open sessions in the project and sign them out"),
  P('users', 'two_factor', "Reset the two-factor authentication of members who work only in this project"),
  P('roles', 'view', 'See roles and their permissions'),
  P('roles', 'manage', 'Create, change and delete roles'),
  P('dashboard_settings', 'manage', 'Configure the dashboard and the application listing for everyone'),
  P('reports', 'view', 'See reports and analytics'),
  P('notifications', 'view', 'See notification templates and the delivery log'),
  P('notifications', 'manage', 'Change notification templates'),
  P('audit', 'view', 'See the activity log'),
  P('audit', 'sign_ins', 'See the sign-in history of the project'),
  P('settings', 'view', 'See project settings'),
  P('settings', 'edit', 'Change project settings (name, public path, default form, statuses)'),
];

export type PermissionKey = string;
export const PERMISSION_KEYS = new Set(PERMISSIONS.map((p) => p.key));
export const isPermission = (k: string) => PERMISSION_KEYS.has(k);

/* Field access levels of a role, narrowest first. */
export const FIELD_LEVELS = ['none', 'masked', 'view', 'edit'] as const;
export type FieldLevel = (typeof FIELD_LEVELS)[number];
export const levelRank = (l: FieldLevel) => FIELD_LEVELS.indexOf(l);
