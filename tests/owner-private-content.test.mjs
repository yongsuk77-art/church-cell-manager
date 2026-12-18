import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { onRequest as apiRequest } from "../functions/api/[[path]].js";
import { DEFAULT_CHURCH_ID, readViewerById } from "../lib/community-access.js";

const USER_PASSWORD = "owner-private-password-1234";

test("메모·심방·기도제목은 소유자만 보이고, 리더 저장 시 원본 데이터는 보존된다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cellId = cellIds(sqlite)[0];
    insertMember(sqlite, "private-member", cellId, "보호성도");

    // 소유자는 기도제목을 만들고 그대로 본다.
    const topicCreated = await callApi(env, ["prayer-topics"], "POST", {
      memberId: "private-member",
      content: "건강 회복을 위해"
    }, owner);
    assert.equal(topicCreated.status, 201);
    const topic = await topicCreated.json();

    const ownerTopics = await callApi(env, ["prayer-topics"], "GET", undefined, owner);
    assert.equal(ownerTopics.status, 200);
    assert.ok((await ownerTopics.json()).prayerTopics.some((item) => item.content === "건강 회복을 위해"));

    const ownerBootstrap = await callApi(env, ["bootstrap"], "GET", undefined, owner);
    const ownerBoot = await ownerBootstrap.json();
    assert.equal(ownerBoot.viewer.canUseMemos, true);
    assert.ok(ownerBoot.prayerTopics.length >= 1);
    assert.ok(ownerBoot.members.find((member) => member.id === "private-member").memo);
    assert.ok(ownerBoot.members.find((member) => member.id === "private-member").prayerRequests);

    const ownerTimeline = await callApi(env, ["members", "private-member", "timeline"], "GET", undefined, owner);
    assert.ok((await ownerTimeline.json()).events.some((event) => event.kind === "prayer"));

    // 리더(민감정보·편집 권한 있음)에게도 메모·심방·기도제목은 보이지 않는다.
    const created = await callApi(env, ["community", "users"], "POST", {
      username: "private-leader",
      displayName: "프라이버시 리더",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canViewSensitive: true,
      canEdit: true
    }, owner);
    assert.equal(created.status, 201);
    const leader = await readViewerById(env, (await created.json()).user.id, DEFAULT_CHURCH_ID);

    const leaderTopics = await callApi(env, ["prayer-topics"], "GET", undefined, leader);
    assert.equal(leaderTopics.status, 200);
    assert.deepEqual((await leaderTopics.json()).prayerTopics, []);

    const leaderTopicCreate = await callApi(env, ["prayer-topics"], "POST", {
      memberId: "private-member",
      content: "리더가 만든 기도"
    }, leader);
    assert.equal(leaderTopicCreate.status, 403);
    assert.equal((await leaderTopicCreate.json()).code, "PRAYER_OWNER_ONLY");

    const leaderTopicPatch = await callApi(env, ["prayer-topics", topic.id], "PATCH", { status: "answered" }, leader);
    assert.equal(leaderTopicPatch.status, 403);
    const leaderTopicDelete = await callApi(env, ["prayer-topics", topic.id], "DELETE", undefined, leader);
    assert.equal(leaderTopicDelete.status, 403);

    const leaderBootstrap = await callApi(env, ["bootstrap"], "GET", undefined, leader);
    const leaderBoot = await leaderBootstrap.json();
    assert.equal(leaderBoot.viewer.canUseMemos, false);
    assert.deepEqual(leaderBoot.prayerTopics, []);
    assert.deepEqual(leaderBoot.notes, []);
    assert.deepEqual(leaderBoot.noteCategories, []);
    const bootMember = leaderBoot.members.find((member) => member.id === "private-member");
    assert.equal(bootMember.memo, "");
    assert.equal(bootMember.prayerRequests, "");

    const leaderNotes = await callApi(env, ["notes"], "GET", undefined, leader);
    assert.equal(leaderNotes.status, 403);
    assert.equal((await leaderNotes.json()).code, "MEMO_OWNER_ONLY");

    const leaderNoteCategories = await callApi(env, ["note-categories"], "GET", undefined, leader);
    assert.equal(leaderNoteCategories.status, 403);
    assert.equal((await leaderNoteCategories.json()).code, "MEMO_OWNER_ONLY");

    const leaderTimeline = await callApi(env, ["members", "private-member", "timeline"], "GET", undefined, leader);
    assert.equal(leaderTimeline.status, 200);
    assert.ok(!(await leaderTimeline.json()).events.some((event) => event.kind === "prayer"));

    // 리더가 성도를 수정해도 저장된 메모·기도제목은 지워지지 않는다.
    const patched = await callApi(env, ["members", "private-member"], "PATCH", {
      name: "보호성도",
      address: "서울시 서산시",
      memo: "리더가 입력한 메모"
    }, leader);
    assert.equal(patched.status, 200);
    const patchedBody = await patched.json();
    const patchedMember = patchedBody.member || patchedBody;
    assert.equal(patchedMember.memo, "");
    assert.equal(patchedMember.prayerRequests, "");
    const stored = sqlite.prepare("SELECT memo, prayer_requests AS prayerRequests FROM members WHERE id = ?")
      .get("private-member");
    assert.equal(stored.memo, "가족 돌봄 메모");
    assert.equal(stored.prayerRequests.length > 0, true);
  } finally {
    sqlite.close();
  }
});

test("오늘의 목양 대시보드는 소유자만 볼 수 있다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cellId = cellIds(sqlite)[0];

    // 관리 권한을 다 가진 리더라도 "오늘의 목양" 대시보드는 막힌다.
    const created = await callApi(env, ["community", "users"], "POST", {
      username: "dashboard-outsider",
      displayName: "대시보드 비소유자",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [cellId],
      canViewSensitive: true,
      canEdit: true,
      canManageCells: true
    }, owner);
    assert.equal(created.status, 201);
    const leader = await readViewerById(env, (await created.json()).user.id, DEFAULT_CHURCH_ID);

    const ownerDashboard = await callApi(env, ["dashboard"], "GET", undefined, owner);
    assert.equal(ownerDashboard.status, 200);
    assert.ok((await ownerDashboard.json()).summary);

    const leaderDashboard = await callApi(env, ["dashboard"], "GET", undefined, leader);
    assert.equal(leaderDashboard.status, 403);
    assert.equal((await leaderDashboard.json()).code, "OWNER_REQUIRED");
  } finally {
    sqlite.close();
  }
});

function insertMember(sqlite, id, cellId, name) {
  const now = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO members (id, cell_id, name, title, phone, home_phone, birth, registered_at, address,
      memo, prayer_requests, baptized, long_absent, photo_key, created_at, updated_at)
     VALUES (?, ?, ?, '', '', '', '', '', '', ?, ?, 0, 0, '', ?, ?)`
  ).run(id, cellId, name, "가족 돌봄 메모", "건강 회복을 위해", now, now);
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
    SESSION_SECRET: "owner-private-session-secret-at-least-32-characters"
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
  if (body) {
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
