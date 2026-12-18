import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { onRequest as apiRequest } from "../functions/api/[[path]].js";
import { DEFAULT_CHURCH_ID, readViewerById } from "../lib/community-access.js";

const USER_PASSWORD = "cell-leader-password-1234";
const INITIAL_PASSWORD = "shc21";

test("셀장은 자기 셀은 전부 관리하고 다른 셀은 이름·전화·생년월일·성별만 볼 수 있다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const [cellA, cellB] = cellIds(sqlite);
    insertFullMember(sqlite, "scope-member-a", cellA, "자기셀성도", { title: "권사", role: "인도자", baptized: 1, longAbsent: 1, phone: "010-1111-2222" });
    insertFullMember(sqlite, "scope-member-b", cellB, "다른셀성도", { title: "장로", role: "팀장", baptized: 1, longAbsent: 1, phone: "010-9999-8888", birth: "1988-07-15" });

    // 소유자가 두 건의 심방 기록과 기도제목을 만든다 (각 셀별 1건).
    for (const memberId of ["scope-member-a", "scope-member-b"]) {
      const visit = await callApi(env, ["visit-notes"], "POST", {
        memberId,
        visitDate: "2026-12-01",
        visitType: "전화",
        summary: `${memberId} 심방 요약`
      }, owner);
      assert.equal(visit.status, 201);
      const topic = await callApi(env, ["prayer-topics"], "POST", {
        memberId,
        content: `${memberId} 기도제목`
      }, owner);
      assert.equal(topic.status, 201);
    }

    const created = await callApi(env, ["community", "users"], "POST", {
      username: "share-leader",
      displayName: "공유 셀장",
      password: INITIAL_PASSWORD,
      role: "cell_leader",
      cellIds: [cellA],
      canViewSensitive: true,
      canEdit: true,
      canViewOtherCells: true,
      canRecordPastoral: true,
      mustChangePassword: true
    }, owner);
    assert.equal(created.status, 201, "초기(짧은) 비밀번호는 첫 로그인 변경 강제 시 허용된다");
    const leader = await readViewerById(env, (await created.json()).user.id, DEFAULT_CHURCH_ID);
    assert.equal(leader.canViewOtherCells, true);
    assert.equal(leader.canRecordPastoral, true);
    assert.equal(leader.mustChangePassword, true);

    // 부트스트랩: 자기 셀은 전체, 다른 셀은 기본 정보만.
    const boot = await (await callApi(env, ["bootstrap"], "GET", undefined, leader)).json();
    assert.equal(boot.viewer.canViewOtherCells, true);
    assert.equal(boot.viewer.canRecordPastoral, true);
    assert.equal(boot.viewer.mustChangePassword, true);
    assert.ok(boot.cells.some((cell) => cell.id === cellB), "다른 셀도 목록에 보인다");
    const own = boot.members.find((member) => member.id === "scope-member-a");
    assert.equal(own.title, "권사");
    assert.equal(own.birth, "1990-03-01");
    assert.equal(own.homePhone, "041-000-2222");
    assert.equal(own.address, "서산시 청로 5");
    assert.equal(own.registeredAt, "2026-01-05");
    assert.ok(own.photoKey, "자기 셀 사진은 보인다");
    const other = boot.members.find((member) => member.id === "scope-member-b");
    assert.equal(other.name, "다른셀성도");
    assert.equal(other.phone, "010-9999-8888");
    assert.equal(other.birth, "1988-07-15");
    assert.equal(other.title, "");
    assert.equal(other.role, "");
    assert.equal(other.homePhone, "");
    assert.equal(other.address, "");
    assert.equal(other.registeredAt, "");
    assert.equal(other.photoKey, "");
    assert.ok(!other.photoUrl);
    assert.equal(other.memo, "");
    assert.equal(other.prayerRequests, "");
    assert.ok(!other.baptized);
    assert.ok(!other.longAbsent);

    // 심방·기도제목은 자기 셀 건만.
    assert.ok(boot.visits.length >= 1);
    assert.ok(boot.visits.every((visit) => visit.memberId === "scope-member-a"));
    assert.ok(boot.prayerTopics.length >= 1);
    assert.ok(boot.prayerTopics.every((topic) => topic.memberId === "scope-member-a"));

    // 기도제목 API: 자기 셀은 읽고 쓰기, 다른 셀은 차단.
    const topicList = await (await callApi(env, ["prayer-topics"], "GET", undefined, leader)).json();
    assert.ok(topicList.prayerTopics.every((topic) => topic.memberId === "scope-member-a"));
    const ownTopic = await callApi(env, ["prayer-topics"], "POST", {
      memberId: "scope-member-a",
      content: "셀장이 적은 기도"
    }, leader);
    assert.equal(ownTopic.status, 201);
    const otherTopic = await callApi(env, ["prayer-topics"], "POST", {
      memberId: "scope-member-b",
      content: "다른 셀 기도"
    }, leader);
    assert.equal(otherTopic.status, 403);

    // 심방 기록 API: 자기 셀만.
    const ownVisit = await callApi(env, ["visit-notes"], "POST", {
      memberId: "scope-member-a",
      visitDate: "2026-12-15",
      visitType: "전화",
      summary: "셀장의 특이사항 기록"
    }, leader);
    assert.equal(ownVisit.status, 201);
    const otherVisit = await callApi(env, ["visit-notes"], "POST", {
      memberId: "scope-member-b",
      visitDate: "2026-12-15",
      visitType: "전화",
      summary: "다른 셀 기록"
    }, leader);
    assert.equal(otherVisit.status, 403);

    // 성도 수정: 자기 셀만.
    const ownPatch = await callApi(env, ["members", "scope-member-a"], "PATCH", { name: "수정성도" }, leader);
    assert.equal(ownPatch.status, 200);
    const otherPatch = await callApi(env, ["members", "scope-member-b"], "PATCH", { name: "다른셀 수정" }, leader);
    assert.equal(otherPatch.status, 403);
    const otherStored = sqlite.prepare("SELECT name FROM members WHERE id = ?").get("scope-member-b");
    assert.equal(otherStored.name, "다른셀성도");

    // 출석체크: 자기 셀 성도만 기록된다.
    const attendance = await callApi(env, ["sunday-attendance"], "POST", {
      attendanceDate: "2026-12-20",
      label: "주일예배 (2026-12-20)",
      presentMemberIds: ["scope-member-a"],
      attendanceStatuses: { "scope-member-a": "present" }
    }, leader);
    assert.ok(attendance.status === 200 || attendance.status === 201);
    const recorded = sqlite.prepare(
      `SELECT r.member_id AS memberId FROM sunday_attendance_records r
       JOIN sunday_attendance_sessions s ON s.id = r.session_id
       WHERE s.attendance_date = ?`
    ).all("2026-12-20").map((row) => row.memberId);
    assert.deepEqual(recorded, ["scope-member-a"]);

    // 타임라인: 자기 셀 성도는 심방 이벤트를 보고, 다른 셀 성도는 접근 자체가 차단된다.
    const ownTimeline = await (await callApi(env, ["members", "scope-member-a", "timeline"], "GET", undefined, leader)).json();
    assert.ok(ownTimeline.events.some((event) => event.kind === "visit"));
    const otherTimeline = await callApi(env, ["members", "scope-member-b", "timeline"], "GET", undefined, leader);
    assert.equal(otherTimeline.status, 403);
  } finally {
    sqlite.close();
  }
});

test("새 권한이 없는 리더는 다른 셀도, 기도제목·심방 기록도 볼 수 없다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const [cellA, cellB] = cellIds(sqlite);
    insertFullMember(sqlite, "plain-member-a", cellA, "일반셀장성도");
    insertFullMember(sqlite, "plain-member-b", cellB, "다른셀성도");
    const created = await callApi(env, ["community", "users"], "POST", {
      username: "plain-leader",
      displayName: "기존방식 리더",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellA],
      canViewSensitive: true,
      canEdit: true
    }, owner);
    assert.equal(created.status, 201);
    const leader = await readViewerById(env, (await created.json()).user.id, DEFAULT_CHURCH_ID);

    const boot = await (await callApi(env, ["bootstrap"], "GET", undefined, leader)).json();
    assert.ok(!boot.members.some((member) => member.id === "plain-member-b"), "다른 셀 성도는 목록에 없다");
    assert.deepEqual(boot.visits, []);
    assert.deepEqual(boot.prayerTopics, []);
    assert.ok(!boot.cells.some((cell) => cell.id === cellB));

    const topics = await callApi(env, ["prayer-topics"], "GET", undefined, leader);
    assert.deepEqual((await topics.json()).prayerTopics, []);
    const visit = await callApi(env, ["visit-notes"], "POST", {
      memberId: "plain-member-a",
      visitDate: "2026-12-15",
      visitType: "전화",
      summary: "기록"
    }, leader);
    assert.equal(visit.status, 403);
    assert.equal((await visit.json()).code, "VISIT_OWNER_ONLY");
  } finally {
    sqlite.close();
  }
});

test("셀장 공유 권한은 소유자만 부여할 수 있고 목록에 노출된다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cellId = cellIds(sqlite)[0];
    const adminCreated = await callApi(env, ["community", "users"], "POST", {
      username: "share-admin",
      displayName: "사용자 관리자",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canEdit: true,
      canManageMembers: true
    }, owner);
    assert.equal(adminCreated.status, 201);
    const admin = await readViewerById(env, (await adminCreated.json()).user.id, DEFAULT_CHURCH_ID);

    const denied = await callApi(env, ["community", "users"], "POST", {
      username: "share-denied",
      displayName: "부여 거부",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canViewOtherCells: true,
      canRecordPastoral: true
    }, admin);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "LEADER_PROFILE_GRANT_DENIED");

    const targetCreated = await callApi(env, ["community", "users"], "POST", {
      username: "share-target",
      displayName: "권한 대상",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canEdit: true
    }, owner);
    assert.equal(targetCreated.status, 201);
    const targetId = (await targetCreated.json()).user.id;
    const patched = await callApi(env, ["community", "users", targetId], "PATCH", {
      canViewOtherCells: true,
      canRecordPastoral: true
    }, owner);
    assert.equal(patched.status, 200);

    const listed = await (await callApi(env, ["community", "users"], "GET", undefined, owner)).json();
    const target = listed.users.find((user) => user.id === targetId);
    assert.equal(target.canViewOtherCells, true);
    assert.equal(target.canRecordPastoral, true);
  } finally {
    sqlite.close();
  }
});

test("자기 비밀번호 변경: 잘못된 현재 비밀번호 401, 짧은 새 비밀번호 400, 성공 시 강제 변경 해제", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cellId = cellIds(sqlite)[0];
    const created = await callApi(env, ["community", "users"], "POST", {
      username: "password-leader",
      displayName: "비밀번호 리더",
      password: INITIAL_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canEdit: true,
      mustChangePassword: true
    }, owner);
    assert.equal(created.status, 201);
    const userId = (await created.json()).user.id;
    const leader = await readViewerById(env, userId, DEFAULT_CHURCH_ID);
    assert.equal(leader.mustChangePassword, true);
    const initialHash = sqlite.prepare("SELECT password_hash AS passwordHash FROM app_users WHERE id = ?").get(userId).passwordHash;

    const wrongCurrent = await callApi(env, ["account", "change-password"], "POST", {
      currentPassword: "wrong-password",
      newPassword: "newpass-1234"
    }, leader);
    assert.equal(wrongCurrent.status, 401);

    const shortNew = await callApi(env, ["account", "change-password"], "POST", {
      currentPassword: INITIAL_PASSWORD,
      newPassword: "abc12"
    }, leader);
    assert.equal(shortNew.status, 400);

    const ownerCall = await callApi(env, ["account", "change-password"], "POST", {
      currentPassword: "anything",
      newPassword: "newpass-1234"
    }, owner);
    assert.equal(ownerCall.status, 400, "소유자 비밀번호는 기존 설정 경로를 사용한다");

    const changed = await callApi(env, ["account", "change-password"], "POST", {
      currentPassword: INITIAL_PASSWORD,
      newPassword: "newpass-1234"
    }, leader);
    assert.equal(changed.status, 200);
    const row = sqlite.prepare("SELECT password_hash AS passwordHash, must_change_password AS mustChangePassword FROM app_users WHERE id = ?").get(userId);
    assert.notEqual(row.passwordHash, initialHash);
    assert.equal(row.mustChangePassword, 0);

    const reloaded = await readViewerById(env, userId, DEFAULT_CHURCH_ID);
    assert.equal(reloaded.mustChangePassword, false);
  } finally {
    sqlite.close();
  }
});

function insertFullMember(sqlite, id, cellId, name, options = {}) {
  const now = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO members (id, cell_id, name, title, role, phone, home_phone, birth, registered_at, address,
      memo, prayer_requests, baptized, long_absent, photo_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    cellId,
    name,
    options.title || "",
    options.role || "",
    options.phone || "010-0000-0000",
    options.homePhone || "041-000-2222",
    options.birth || "1990-03-01",
    options.registeredAt || "2026-01-05",
    options.address || "서산시 청로 5",
    "가족 돌봄 메모",
    "건강 회복을 위해",
    options.baptized ?? 0,
    options.longAbsent ?? 0,
    options.photoKey === undefined ? `photos/${id}.png` : options.photoKey,
    now,
    now
  );
}

function cellIds(sqlite) {
  return sqlite.prepare(
    "SELECT id FROM cells WHERE church_id = ? ORDER BY sort_order, name"
  ).all(DEFAULT_CHURCH_ID).map((row) => row.id);
}

function createDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON");
  const directory = new URL("../migrations/", import.meta.url);
  const files = readdirSync(directory).filter((name) => name.endsWith(".sql")).sort();
  for (const file of files) sqlite.exec(readFileSync(new URL(file, directory), "utf8"));
  return sqlite;
}

function createEnv(sqlite) {
  return {
    DB: d1Adapter(sqlite),
    SITE_PASSWORD: "owner-password-1234",
    SESSION_SECRET: "cell-leader-session-secret-at-least-32-chars"
  };
}

function callApi(env, path, method, body, viewer) {
  return apiRequest({
    request: request(`/api/${path.map(encodeURIComponent).join("/")}`, method, body),
    env,
    params: { path },
    data: {
      viewer,
      viewerRole: viewer?.role === "owner" || viewer?.role === "pastor" ? "admin" : undefined
    }
  });
}

function request(path, method = "GET", body) {
  const headers = new Headers();
  headers.set("CF-IPCountry", "KR");
  headers.set("CF-Connecting-IP", "203.0.113.89");
  let requestBody = body;
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    requestBody = JSON.stringify(body);
  }
  return new Request(`https://church-cell-manager.pages.dev${path}`, {
    method,
    headers,
    body: requestBody
  });
}

function d1Adapter(sqlite) {
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      const bound = [];
      const api = {
        bind(...values) {
          bound.splice(0, bound.length, ...values);
          return api;
        },
        async first() {
          return statement.get(...bound) || null;
        },
        async all() {
          return { results: statement.all(...bound) };
        },
        async run() {
          const result = statement.run(...bound);
          return { meta: { changes: Number(result.changes || 0), last_row_id: result.lastInsertRowid } };
        }
      };
      return api;
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
}
