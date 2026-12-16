import { Router } from 'express';
import { setPublicResolver, type Api } from './http/api';
import { resolvePublicTarget } from './forms/public-resolve';
import { adminManagementApi } from './modules/admin-management';
import { applicationsApi } from './modules/applications';
import { exportsApi } from './modules/exports';
import { formsApi } from './modules/forms';
import { mastersApi } from './modules/masters';
import { membersApi } from './modules/members';
import { notificationsApi } from './modules/notifications';
import { peopleApi } from './modules/people';
import { platformApi } from './modules/platform';
import { plansApi } from './modules/plans';
import { publicApi } from './modules/public';
import { settingsApi } from './modules/settings';
import { staffAuthApi } from './modules/staff-auth';
import { websiteApi } from './modules/website';

setPublicResolver(resolvePublicTarget);

/* Every module's endpoints. */
export const apis = (): Api[] => [
  platformApi,
  adminManagementApi,
  peopleApi,
  plansApi,
  staffAuthApi,
  membersApi,
  settingsApi,
  formsApi,
  mastersApi,
  applicationsApi,
  exportsApi,
  notificationsApi,
  websiteApi,
  publicApi,
];

export function apiRouter(): Router {
  const router = Router();
  for (const api of apis()) router.use(api.router);
  return router;
}
