/** 组织层出口：四实体校验、权限矩阵、界面三态投影。 */

export {
  E_ORG_CONTRACT_INVALID,
  E_ORG_DANGLING_REF,
  ORG_KEYS,
  ROLE_KEYS,
  MEMBER_KEYS as ORG_MEMBER_KEYS,
  KB_SCOPE_KEYS,
  ENTITY_KEYS,
  ORG_SCHEMA_VERSION,
  MEMBER_STATUS,
  IM_CHANNEL_IDS,
  LIMIT_KEYS,
  validateOrg,
  validateRole,
  validateMember,
  validateKbScope,
  validateOrgState,
  scopeAccessFor,
  collectionsFor,
} from './model.js'

export {
  ACTIONS,
  COMPANY_ACTIONS,
  IRREVERSIBLE_ACTIONS,
  TIERS,
  ROLE_IDS,
  ROLE_DEFAULTS,
  MATRIX,
  ACTION_LABELS,
  hasRole,
  hasAction,
  roleNameOf,
  roleTierFor,
  rowFor,
  defaultsFor,
  composeRole,
  effectiveFor,
  checkRoleAction,
  explain,
} from './matrix.js'

export {
  WIDGET_SURFACES,
  STRIP_SURFACES,
  CANDIDATE_SURFACES,
  SURFACE_IDS,
  SURFACE_STATES,
  SURFACE_META,
  SURFACE_MATRIX,
  DEFAULT_SURFACE_STATE,
  hasSurface,
  surfaceTitleOf,
  stateFor,
  projectSurfaces,
  publicSurfaces,
  visibleSurfaceIds,
  canUseSurface,
} from './surface.js'

export {
  HTTP_SEMANTICS,
  GATE_CONTRACT,
  isSatisfiable,
  checkGateFailure,
  gateFailure,
} from './contract.js'

/** 本层版本：模型或矩阵形状变化时抬，让存档能判「这份数据是哪版写的」。 */
export const ORG_LAYER_VERSION = 1
