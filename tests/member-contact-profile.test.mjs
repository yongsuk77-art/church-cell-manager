import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { onRequest as apiRequest } from "../functions/api/[[path]].js";
import { DEFAULT_CHURCH_ID, readViewerById } from "../lib/community-access.js";

const USER_PASSWORD = "contact-profile-password-1234";

function expectedAge(birthYear, birthMonth, birthDay) {
  const now = new Date();
  let age = now.getFullYear() - birthYear;
  const thisYearBirthday = new Date(now.getFullYear(), birthMonth - 1, birthDay);
  if (now < thisYearBirthday) age -= 1;
  return age;
}

test("기본 정보 뷰 계정은 이름·전화·나이·성별용 데이터만 보고 관리 동작은 할 수 있다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cellId = cellIds(sqlite)[0];
    const recentRegistered = localDate(new Date());
    const oldRegistered = localDate(new Date(Date.now() - 730 * 24 * 60 * 60 * 1000));
    insertFullMember(sqlite, "contact-member", cellId, "연락성도", {
      phone: "010-1111-2222",
      birth: "1990-03-01",
      registeredAt: recentRegistered,
      address: "서산시청로 1",
      homePhone: "041-000-1111",
      photoKey: "members/contact-member/current.png"
    });
    insertFullMember(sqlite, "old-member", cellId, "오래된성도", {
      phone: "010-3333-4444",
      registeredAt: oldRegistered
    });

    // 소유자가 "기본 정보만 보기" 권한 계정을 만든다 (편집·셀 관리 포함).
    const created = await callApi(env, ["community", "users"], "POST", {
      username: "contact-leader",
      displayName: "기본정보 리더",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canViewSensitive: false,
      canViewContact: true,
      canEdit: true,
      canManageCells: true
    }, owner);
    assert.equal(created.status, 201);
    const userId = (await created.json()).user.id;
    const leader = await readViewerById(env, userId, DEFAULT_CHURCH_ID);
    assert.equal(leader.canViewContact, true);
    assert.equal(leader.canViewSensitive, false);

    // 부트스트랩: 이름·전화는 보이고, 생일·주소·집전화·등록일·사진·메모·기도제목은 가려진다.
    const boot = await (await callApi(env, ["bootstrap"], "GET", undefined, leader)).json();
    assert.equal(boot.viewer.canViewContact, true);
    const member = boot.members.find((item) => item.id === "contact-member");
    assert.equal(member.name, "연락성도");
    assert.equal(member.phone, "010-1111-2222");
    assert.equal(member.birth, "");
    assert.equal(member.homePhone, "");
    assert.equal(member.address, "");
    assert.equal(member.registeredAt, "");
    assert.equal(member.memo, "");
    assert.equal(member.prayerRequests, "");
    assert.equal(member.photoKey, "");
    assert.ok(!member.photoUrl);
    assert.equal(member.age, expectedAge(1990, 3, 1));
    assert.equal(member.newBeliever, true);
    assert.equal(boot.members.find((item) => item.id === "old-member").newBeliever, false);
    assert.deepEqual(boot.visits, []);

    // 관리 동작: 저장(이름·전화는 바뀌고 가려진 필드는 보존), 제적·복구, 토요예배 출석 저장.
    const patched = await callApi(env, ["members", "contact-member"], "PATCH", {
      name: "개명성도",
      phone: "010-5555-6666",
      birth: "",
      registeredAt: "",
      address: "",
      homePhone: "",
      photoKey: ""
    }, leader);
    assert.equal(patched.status, 200);
    const stored = sqlite.prepare(
      "SELECT name, phone, birth, registered_at AS registeredAt, address, home_phone AS homePhone, photo_key AS photoKey, memo, prayer_requests AS prayerRequests FROM members WHERE id = ?"
    ).get("contact-member");
    assert.equal(stored.name, "개명성도");
    assert.equal(stored.phone, "010-5555-6666");
    assert.equal(stored.birth, "1990-03-01");
    assert.equal(stored.registeredAt, recentRegistered);
    assert.equal(stored.address, "서산시청로 1");
    assert.equal(stored.homePhone, "041-000-1111");
    assert.equal(stored.photoKey, "members/contact-member/current.png");
    assert.equal(stored.memo, "가족 돌봄 메모");
    assert.ok(stored.prayerRequests.length > 0);

    const archived = await callApi(env, ["members", "contact-member", "archive"], "POST", {}, leader);
    assert.equal(archived.status, 200);
    const restored = await callApi(env, ["members", "contact-member", "restore"], "POST", {}, leader);
    assert.equal(restored.status, 200);

    const attendance = await callApi(env, ["sunday-attendance"], "POST", {
      attendanceDate: "2026-12-19",
      label: "토요예배 (2026-12-19)",
      presentMemberIds: ["contact-member"],
      attendanceStatuses: { "contact-member": "present" }
    }, leader);
    assert.ok(attendance.status === 200 || attendance.status === 201);
    const sessionRow = sqlite.prepare(
      "SELECT attendance_date AS attendanceDate, label FROM sunday_attendance_sessions WHERE attendance_date = ?"
    ).get("2026-12-19");
    assert.equal(sessionRow.label, "토요예배 (2026-12-19)");

    // 사진은 목록·업로드·열람 모두 차단된다.
    const photoList = await callApi(env, ["members", "contact-member", "photos"], "GET", undefined, leader);
    assert.equal(photoList.status, 403);
    assert.equal((await photoList.json()).code, "PHOTO_PROFILE_RESTRICTED");
    const photoUpload = await callApi(env, ["members", "contact-member", "photo"], "POST", {}, leader);
    assert.equal(photoUpload.status, 403);
    const photoFile = await callApi(env, ["photos", "members/contact-member/current.png"], "GET", undefined, leader);
    assert.equal(photoFile.status, 404);

    // 타임라인에도 심방 이벤트는 없다(소유자 전용 기존 정책).
    const timeline = await (await callApi(env, ["members", "contact-member", "timeline"], "GET", undefined, leader)).json();
    assert.ok(!timeline.events.some((event) => event.kind === "visit"));
  } finally {
    sqlite.close();
  }
});

test("민감정보 열람이 켜져 있으면 기본 정보 뷰 플래그는 무시된다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cellId = cellIds(sqlite)[0];
    insertFullMember(sqlite, "sensitive-contact-member", cellId, "민감리더성도", {
      birth: "1988-07-15",
      registeredAt: localDate(new Date())
    });
    const created = await callApi(env, ["community", "users"], "POST", {
      username: "sensitive-contact",
      displayName: "민감정보 리더",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canViewSensitive: true,
      canViewContact: true,
      canEdit: true
    }, owner);
    assert.equal(created.status, 201);
    const viewer = await readViewerById(env, (await created.json()).user.id, DEFAULT_CHURCH_ID);
    const boot = await (await callApi(env, ["bootstrap"], "GET", undefined, viewer)).json();
    const member = boot.members.find((item) => item.id === "sensitive-contact-member");
    assert.equal(member.birth, "1988-07-15");
    assert.equal(member.newBeliever, undefined);
  } finally {
    sqlite.close();
  }
});

test("기본 정보 뷰가 아닌 민감정보 가림 계정은 전화도 계속 가려진다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cellId = cellIds(sqlite)[0];
    insertFullMember(sqlite, "masked-member", cellId, "가림성도", { phone: "010-7777-8888" });
    const created = await callApi(env, ["community", "users"], "POST", {
      username: "masked-viewer",
      displayName: "가림 조회자",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canViewSensitive: false,
      canEdit: true
    }, owner);
    assert.equal(created.status, 201);
    const viewer = await readViewerById(env, (await created.json()).user.id, DEFAULT_CHURCH_ID);
    const boot = await (await callApi(env, ["bootstrap"], "GET", undefined, viewer)).json();
    const member = boot.members.find((item) => item.id === "masked-member");
    assert.equal(member.phone, "");
    assert.equal(member.birth, "");
  } finally {
    sqlite.close();
  }
});

test("기본 정보 뷰 권한은 소유자만 부여할 수 있고 사용자 목록에 노출된다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cellId = cellIds(sqlite)[0];
    const adminCreated = await callApi(env, ["community", "users"], "POST", {
      username: "contact-admin",
      displayName: "사용자 관리 권한",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canEdit: true,
      canManageMembers: true
    }, owner);
    assert.equal(adminCreated.status, 201);
    const admin = await readViewerById(env, (await adminCreated.json()).user.id, DEFAULT_CHURCH_ID);

    const denied = await callApi(env, ["community", "users"], "POST", {
      username: "contact-denied",
      displayName: "부여 시도",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canViewContact: true
    }, admin);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "CONTACT_VIEW_GRANT_DENIED");

    const targetCreated = await callApi(env, ["community", "users"], "POST", {
      username: "contact-target",
      displayName: "기본정보 대상",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canEdit: true
    }, owner);
    assert.equal(targetCreated.status, 201);
    const targetId = (await targetCreated.json()).user.id;
    const patched = await callApi(env, ["community", "users", targetId], "PATCH", {
      canViewSensitive: false,
      canViewContact: true
    }, owner);
    assert.equal(patched.status, 200);

    const listed = await (await callApi(env, ["community", "users"], "GET", undefined, owner)).json();
    const target = listed.users.find((user) => user.id === targetId);
    assert.equal(target.canViewContact, true);
    assert.equal(target.canViewSensitive, false);
  } finally {
    sqlite.close();
  }
});

test("앱 설치 자산(아이콘·매니페스트·서비스워커 fetch 핸들러)이 준비된다", () => {
  const middleware = readFileSync(new URL("../functions/_middleware.js", import.meta.url), "utf8");
  assert.ok(middleware.includes('"/pwa-icon-192.png"'), "매니페스트 아이콘이 공개 자산 목록에 있어야 한다");
  const sw = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  assert.ok(sw.includes('addEventListener("fetch"'), "서비스 워커에 fetch 핸들러(설치 기준)가 있어야 한다");
  const manifest = JSON.parse(readFileSync(new URL("../public/manifest.webmanifest", import.meta.url), "utf8"));
  assert.ok(manifest.icons.some((icon) => icon.src === "/pwa-icon-192.png"));
  const indexHtml = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.ok(indexHtml.includes("installBanner"), "본 화면에 앱 설치 배너가 있어야 한다");
});

function insertFullMember(sqlite, id, cellId, name, options = {}) {
  const now = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO members (id, cell_id, name, title, phone, home_phone, birth, registered_at, address,
      memo, prayer_requests, baptized, long_absent, photo_key, created_at, updated_at)
     VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`
  ).run(
    id,
    cellId,
    name,
    options.phone || "",
    options.homePhone || "",
    options.birth || "",
    options.registeredAt || "",
    options.address || "",
    "가족 돌봄 메모",
    "건강 회복을 위해",
    options.photoKey || "",
    now,
    now
  );
}

function localDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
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
    SESSION_SECRET: "contact-profile-session-secret-at-least-32-characters"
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
