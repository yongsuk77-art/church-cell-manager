export const OWNER_USER_ID = "owner";
export const DEFAULT_CHURCH_ID = "church-seosan";
export const DEFAULT_CHURCH_NAME = "서산교회";
export const USER_ROLES = new Set(["pastor", "cell_leader", "viewer"]);

export function ownerViewer(options = {}) {
  const churches = normalizeChurches(options.churches);
  const churchId = clean(options.churchId) || churches[0]?.id || DEFAULT_CHURCH_ID;
  const church = churches.find((item) => item.id === churchId);
  return {
    id: OWNER_USER_ID,
    username: "admin",
    displayName: "관리자",
    role: "owner",
    canViewSensitive: true,
    canEdit: true,
    canManageMembers: true,
    canManageCells: true,
    allCells: true,
    cellIds: [],
    churchCellIds: uniqueIds(options.churchCellIds),
    churchId,
    churchName: clean(options.churchName) || church?.name || DEFAULT_CHURCH_NAME,
    churches,
    scopeReady: Boolean(options.scopeReady),
    status: "active"
  };
}

export async function readViewerById(env, userId, requestedChurchId = "") {
  const id = clean(userId);
  if (!id) return null;
  if (!env?.DB) return id === OWNER_USER_ID ? ownerViewer() : null;

  try {
    if (id === OWNER_USER_ID) return await readOwnerViewer(env, requestedChurchId);
    const identity = await env.DB.prepare(
      `SELECT id, username, display_name AS displayName, last_church_id AS lastChurchId,
        must_change_password AS mustChangePassword
       FROM app_users WHERE id = ? AND status = 'active'`
    ).bind(id).first();
    if (!identity) return null;
    return readMembershipViewer(env, identity, requestedChurchId || identity.lastChurchId);
  } catch {
    return readLegacyViewerById(env, id);
  }
}

export async function readViewerByUsername(env, username, requestedChurchId = "") {
  const normalized = normalizeUsername(username);
  if (!normalized || normalized === "admin" || normalized === "owner" || !env?.DB) return null;
  try {
    const identity = await env.DB.prepare(
      `SELECT id, username, display_name AS displayName, password_hash AS passwordHash,
        last_church_id AS lastChurchId, must_change_password AS mustChangePassword
       FROM app_users WHERE username = ? COLLATE NOCASE AND status = 'active'`
    ).bind(normalized).first();
    if (!identity) return null;
    const viewer = await readMembershipViewer(env, identity, requestedChurchId || identity.lastChurchId);
    return viewer ? { ...viewer, passwordHash: clean(identity.passwordHash) } : null;
  } catch {
    return readLegacyViewerByUsername(env, normalized);
  }
}

async function readOwnerViewer(env, requestedChurchId) {
  const churchRows = await env.DB.prepare(
    `SELECT id, name FROM churches WHERE status = 'active' ORDER BY created_at, name`
  ).all();
  const churches = normalizeChurches(churchRows.results);
  const preferred = clean(requestedChurchId) || await readOwnerLastChurchId(env);
  const church = churches.find((item) => item.id === preferred) || churches[0]
    || { id: DEFAULT_CHURCH_ID, name: DEFAULT_CHURCH_NAME };
  const churchCellIds = await readChurchCellIds(env, church.id);
  return ownerViewer({
    churchId: church.id,
    churchName: church.name,
    churches,
    churchCellIds,
    scopeReady: true
  });
}

async function readOwnerLastChurchId(env) {
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM app_settings WHERE key = 'owner.lastChurchId'"
    ).first();
    return clean(row?.value);
  } catch {
    return "";
  }
}

async function readMembershipViewer(env, identity, requestedChurchId) {
  const memberships = await env.DB.prepare(
      `SELECT cm.church_id AS churchId, c.name AS churchName, cm.role,
        cm.can_view_sensitive AS canViewSensitive, cm.can_edit AS canEdit,
        cm.can_manage_members AS canManageMembers, cm.can_manage_cells AS canManageCells,
        cm.can_view_contact AS canViewContact, cm.all_cells AS allCells,
        cm.can_view_other_cells AS canViewOtherCells, cm.can_record_pastoral AS canRecordPastoral
     FROM church_memberships cm
     JOIN churches c ON c.id = cm.church_id
     WHERE cm.user_id = ? AND cm.status = 'active' AND c.status = 'active'
     ORDER BY cm.approved_at, c.name`
  ).bind(identity.id).all();
  const rows = memberships.results || [];
  if (!rows.length) return null;
  const requested = clean(requestedChurchId);
  const membership = rows.find((item) => clean(item.churchId) === requested) || rows[0];
  const churchId = clean(membership.churchId);
  const [assigned, churchCellIds] = await Promise.all([
    env.DB.prepare(
      `SELECT cmc.cell_id AS cellId
       FROM church_membership_cells cmc
       JOIN cells c ON c.id = cmc.cell_id
       WHERE cmc.church_id = ? AND cmc.user_id = ? AND c.church_id = ?
       ORDER BY c.sort_order, c.name`
    ).bind(churchId, identity.id, churchId).all(),
    readChurchCellIds(env, churchId)
  ]);
  return normalizeTrustedViewer({
    ...identity,
    ...membership,
    churchId,
    churchName: membership.churchName,
    churches: rows.map((item) => ({ id: item.churchId, name: item.churchName })),
    cellIds: (assigned.results || []).map((item) => item.cellId),
    churchCellIds,
    scopeReady: true,
    status: "active"
  });
}

async function readChurchCellIds(env, churchId) {
  const rows = await env.DB.prepare(
    "SELECT id FROM cells WHERE church_id = ? ORDER BY sort_order, name"
  ).bind(churchId).all();
  return (rows.results || []).map((item) => clean(item.id)).filter(Boolean);
}

async function readLegacyViewerById(env, id) {
  if (id === OWNER_USER_ID) return ownerViewer();
  try {
    const row = await env.DB.prepare(
      `SELECT id, username, display_name AS displayName, role,
        can_view_sensitive AS canViewSensitive, can_edit AS canEdit,
        must_change_password AS mustChangePassword, status
       FROM app_users WHERE id = ? AND status = 'active'`
    ).bind(id).first();
    return row ? hydrateLegacyViewer(env, row) : null;
  } catch {
    return null;
  }
}

async function readLegacyViewerByUsername(env, username) {
  try {
    const row = await env.DB.prepare(
      `SELECT id, username, display_name AS displayName, role, password_hash AS passwordHash,
        can_view_sensitive AS canViewSensitive, can_edit AS canEdit,
        must_change_password AS mustChangePassword, status
       FROM app_users WHERE username = ? COLLATE NOCASE AND status = 'active'`
    ).bind(username).first();
    if (!row) return null;
    return { ...(await hydrateLegacyViewer(env, row)), passwordHash: clean(row.passwordHash) };
  } catch {
    return null;
  }
}

async function hydrateLegacyViewer(env, row) {
  const cells = await env.DB.prepare(
    "SELECT cell_id AS cellId FROM app_user_cells WHERE user_id = ? ORDER BY cell_id"
  ).bind(row.id).all();
  return normalizeTrustedViewer({
    ...row,
    cellIds: (cells.results || []).map((item) => item.cellId),
    churchId: DEFAULT_CHURCH_ID,
    churchName: DEFAULT_CHURCH_NAME,
    churches: [{ id: DEFAULT_CHURCH_ID, name: DEFAULT_CHURCH_NAME }],
    scopeReady: false
  });
}

export function normalizeTrustedViewer(value) {
  if (!value || typeof value !== "object") return null;
  if (value.id === OWNER_USER_ID || value.role === "owner") {
    return ownerViewer({
      churchId: value.churchId,
      churchName: value.churchName,
      churches: value.churches,
      churchCellIds: value.churchCellIds,
      scopeReady: value.scopeReady
    });
  }
  const role = USER_ROLES.has(value.role) ? value.role : "";
  const id = clean(value.id);
  if (!id || !role || value.status === "disabled" || value.status === "pending") return null;
  const churches = normalizeChurches(value.churches);
  const churchId = clean(value.churchId) || churches[0]?.id || DEFAULT_CHURCH_ID;
  const church = churches.find((item) => item.id === churchId);
  return {
    id,
    username: normalizeUsername(value.username),
    displayName: clean(value.displayName || value.display_name).slice(0, 80),
    role,
    canViewSensitive: truthy(value.canViewSensitive ?? value.can_view_sensitive),
    canEdit: truthy(value.canEdit ?? value.can_edit) && role !== "viewer",
    canManageMembers: truthy(value.canManageMembers ?? value.can_manage_members),
    canManageCells: truthy(value.canManageCells ?? value.can_manage_cells),
    canViewContact: truthy(value.canViewContact ?? value.can_view_contact),
    canViewOtherCells: truthy(value.canViewOtherCells ?? value.can_view_other_cells),
    canRecordPastoral: truthy(value.canRecordPastoral ?? value.can_record_pastoral),
    mustChangePassword: truthy(value.mustChangePassword ?? value.must_change_password),
    allCells: truthy(value.allCells ?? value.all_cells),
    cellIds: uniqueIds(value.cellIds),
    churchCellIds: uniqueIds(value.churchCellIds),
    churchId,
    churchName: clean(value.churchName) || church?.name || DEFAULT_CHURCH_NAME,
    churches,
    scopeReady: Boolean(value.scopeReady),
    status: "active"
  };
}

export function publicViewer(viewer) {
  const normalized = normalizeTrustedViewer(viewer) || ownerViewer();
  return {
    id: normalized.id,
    username: normalized.username,
    displayName: normalized.displayName,
    role: normalized.role,
    roleLabel: viewerRoleLabel(normalized.role),
    canViewSensitive: normalized.canViewSensitive,
    canEdit: normalized.canEdit,
    canManageUsers: viewerCanManageUsers(normalized),
    canManageCells: viewerCanManageCells(normalized),
    canViewContact: Boolean(normalized.canViewContact),
    canViewOtherCells: Boolean(normalized.canViewOtherCells),
    canRecordPastoral: Boolean(normalized.canRecordPastoral),
    mustChangePassword: Boolean(normalized.mustChangePassword),
    canManageSettings: normalized.role === "owner",
    canUseMemos: viewerCanUseMemos(normalized),
    hasGlobalScope: viewerHasGlobalScope(normalized),
    allCells: Boolean(normalized.allCells),
    cellIds: [...normalized.cellIds],
    accessibleCellIds: viewerAccessibleCellIds(normalized),
    churchId: normalized.churchId,
    churchName: normalized.churchName,
    churches: normalized.churches.map((church) => ({ ...church }))
  };
}

export function viewerRoleLabel(role) {
  return {
    owner: "소유자",
    pastor: "교역자",
    cell_leader: "셀리더",
    viewer: "조회자"
  }[role] || "조회자";
}

export function viewerHasGlobalScope(viewer) {
  // allCells 계정은 교회 전체 셀(앞으로 만들어지는 셀 포함)을 소유자와 동일하게 본다.
  return viewer?.role === "owner" || Boolean(viewer?.allCells);
}

export function viewerAccessibleCellIds(viewer) {
  if (!viewer) return [];
  if (viewerHasGlobalScope(viewer) && viewer.scopeReady) return [...viewer.churchCellIds];
  return [...(viewer.cellIds || [])];
}

export function viewerCanAccessCell(viewer, cellId) {
  if (!viewer) return false;
  if (viewerHasGlobalScope(viewer) && !viewer.scopeReady) return true;
  return viewerAccessibleCellIds(viewer).includes(clean(cellId));
}

export function viewerCanEdit(viewer) {
  return Boolean(viewer?.canEdit) && viewer?.role !== "viewer";
}

export function viewerCanViewSensitive(viewer) {
  return Boolean(viewer?.canViewSensitive) || viewer?.role === "owner";
}

export function viewerHasRestrictedProfile(viewer) {
  // 기본 정보 뷰: 생일·주소·사진 등 개인신상은 가리고 이름·전화·나이·성별(셀)만 보여준다.
  return Boolean(viewer?.canViewContact) && !viewerCanViewSensitive(viewer);
}

export function viewerCanViewOtherCells(viewer) {
  // 다른 셀 성도 목록을 기본 정보(이름·전화·생년월일·성별)만 열람하는 권한.
  return Boolean(viewer?.canViewOtherCells);
}

export function viewerCanRecordPastoral(viewer) {
  // 자기 담당 셀의 기도제목·심방 기록을 읽고 쓰는 권한(소유자는 항상 가능).
  return viewer?.role === "owner" || Boolean(viewer?.canRecordPastoral);
}

export function viewerSeesOtherCellsBasicOnly(viewer, cellId) {
  // 다른 셀 기본 정보 뷰가 적용되는 성도인지 (자기 셀/전체 권한이면 false).
  return viewerCanViewOtherCells(viewer)
    && !viewerHasGlobalScope(viewer)
    && !viewerCanAccessCell(viewer, cellId);
}

export function viewerCanManageUsers(viewer) {
  return viewer?.role === "owner" || Boolean(viewer?.canManageMembers);
}

export function viewerCanManageCells(viewer) {
  // 셀 추가·수정 권한: 소유자, "셀 관리" 권한을 부여받은 계정, 기존 사용자 관리 권한 계정(하위 호환).
  return viewer?.role === "owner" || Boolean(viewer?.canManageCells) || Boolean(viewer?.canManageMembers);
}

export function requireCellManagement(viewer) {
  requireViewer(viewer);
  if (!viewerCanManageCells(viewer)) {
    throw accessError("셀을 추가하거나 수정할 권한이 없습니다", 403, "CELL_MANAGEMENT_REQUIRED");
  }
  return viewer;
}

export function viewerCanDeleteMembers(viewer) {
  return viewer?.role === "owner" || viewer?.role === "pastor";
}

export function viewerCanUseMemos(viewer) {
  // 메모는 소유자만 사용할 수 있다.
  return viewer?.role === "owner";
}

export function filterMembersForViewer(rows, viewer) {
  const values = Array.isArray(rows) ? rows : [];
  if (viewerHasGlobalScope(viewer) && !viewer?.scopeReady) return values;
  return values.filter((member) => viewerCanAccessCell(viewer, member.cellId || member.cell_id));
}

export function maskMemberForViewer(member, viewer) {
  if (!member) return member;
  if (viewerHasRestrictedProfile(viewer)) {
    // 기본 정보 뷰: 이름·전화는 그대로 두고, 나이·새신자 여부만 계산해 전달한다.
    // 생년월일·주소·집전화·등록일·사진·메모·기도제목은 전달하지 않는다.
    return {
      ...member,
      homePhone: "",
      birth: "",
      address: "",
      registeredAt: "",
      photoKey: "",
      photoUrl: "",
      memo: "",
      prayerRequests: "",
      age: memberAgeFromBirth(member.birth),
      newBeliever: memberIsNewBeliever(member.registeredAt)
    };
  }
  if (viewerSeesOtherCellsBasicOnly(viewer, member.cellId || member.cell_id)) {
    // 다른 셀: 이름·전화·생년월일(성별은 셀에서)만 남기고 관리·개인 필드는 가린다.
    return {
      ...member,
      title: "",
      role: "",
      homePhone: "",
      address: "",
      registeredAt: "",
      memo: "",
      prayerRequests: "",
      photoKey: "",
      photoUrl: "",
      baptized: 0,
      longAbsent: 0
    };
  }
  const masked = viewerCanViewSensitive(viewer)
    ? member
    : { ...member, phone: "", homePhone: "", birth: "", address: "" };
  // 성도 메모·기도제목 입력값은 소유자만 본다.
  if (viewer?.role === "owner") return masked;
  return { ...masked, memo: "", prayerRequests: "" };
}

export function memberAgeFromBirth(birth) {
  const match = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(birth || ""));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const now = new Date(Date.now() + 9 * 60 * 60 * 1000); // 한국 시간 기준
  let age = now.getUTCFullYear() - year;
  const monthIndex = now.getUTCMonth() + 1;
  if (monthIndex < month || (monthIndex === month && now.getUTCDate() < day)) age -= 1;
  return age >= 0 && age < 130 ? age : null;
}

export function memberIsNewBeliever(registeredAt) {
  const match = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(registeredAt || ""));
  if (!match) return false;
  const now = new Date(Date.now() + 9 * 60 * 60 * 1000); // 한국 시간 기준
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const registered = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (!Number.isFinite(registered) || registered > today) return false;
  const limit = new Date(registered);
  limit.setUTCMonth(limit.getUTCMonth() + 6);
  return today < limit.getTime();
}

export function maskVisitForViewer(visit, viewer) {
  if (!visit || viewerCanViewSensitive(viewer)) return visit;
  return { ...visit, summary: "보호된 심방 기록", prayer: "", action: "", rawPayload: "" };
}

export function maskPrayerForViewer(topic, viewer) {
  // 기도제목은 소유자만 본다.
  if (!topic || viewer?.role === "owner") return topic;
  return { ...topic, content: "보호된 기도제목", answeredNote: "" };
}

export function maskTaskForViewer(task, viewer) {
  if (!task || viewerCanViewSensitive(viewer)) return task;
  return { ...task, note: "" };
}

export async function assertViewerMemberAccess(env, viewer, memberId) {
  let row;
  try {
    row = await env.DB.prepare(
      `SELECT m.id, m.cell_id AS cellId, c.church_id AS churchId
       FROM members m JOIN cells c ON c.id = m.cell_id WHERE m.id = ?`
    ).bind(clean(memberId)).first();
  } catch {
    try {
      row = await env.DB.prepare("SELECT id, cell_id AS cellId FROM members WHERE id = ?")
        .bind(clean(memberId)).first();
    } catch (error) {
      // Legacy integration fixtures predate the member table. Production schemas always have it.
      if (viewerHasGlobalScope(viewer) && !viewer?.scopeReady) {
        return { id: clean(memberId), cellId: "", churchId: DEFAULT_CHURCH_ID };
      }
      throw error;
    }
  }
  if (!row || (viewer?.scopeReady && clean(row.churchId) !== clean(viewer.churchId))
    || !viewerCanAccessCell(viewer, row.cellId)) {
    throw accessError("성도 자료에 접근할 권한이 없습니다", 403, "MEMBER_SCOPE_DENIED");
  }
  return row;
}

export function assertViewerCellAccess(viewer, cellId) {
  if (!viewerCanAccessCell(viewer, cellId)) {
    throw accessError("해당 셀을 관리할 권한이 없습니다", 403, "CELL_SCOPE_DENIED");
  }
}

export function requireViewer(viewer) {
  if (!viewer) throw accessError("로그인이 필요합니다", 401, "LOGIN_REQUIRED");
  return viewer;
}

export function requireViewerEdit(viewer) {
  requireViewer(viewer);
  if (!viewerCanEdit(viewer)) {
    throw accessError("수정 권한이 없습니다", 403, "EDIT_PERMISSION_REQUIRED");
  }
  return viewer;
}

export function requireChurchAdmin(viewer) {
  requireViewer(viewer);
  if (!viewerCanManageUsers(viewer)) {
    throw accessError("공동 사용자 관리 권한이 필요합니다", 403, "CHURCH_ADMIN_REQUIRED");
  }
  return viewer;
}

export function requireOwner(viewer) {
  requireViewer(viewer);
  if (viewer?.role !== "owner") {
    throw accessError("소유자 권한이 필요합니다", 403, "OWNER_REQUIRED");
  }
  return viewer;
}

export function viewerAuditActor(viewer) {
  const normalized = normalizeTrustedViewer(viewer) || ownerViewer();
  return normalized.id === OWNER_USER_ID
    ? "owner"
    : `user:${normalized.id}:${normalized.displayName || normalized.username}`.slice(0, 180);
}

export function normalizeUsername(value) {
  return clean(value).toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40);
}

function normalizeChurches(values) {
  const seen = new Set();
  return (Array.isArray(values) ? values : [])
    .map((value) => ({ id: clean(value?.id || value?.churchId), name: clean(value?.name || value?.churchName) }))
    .filter((value) => value.id && value.name && !seen.has(value.id) && seen.add(value.id));
}

function uniqueIds(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(clean).filter(Boolean))];
}

function accessError(message, status, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function truthy(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function clean(value) {
  return String(value || "").trim();
}
