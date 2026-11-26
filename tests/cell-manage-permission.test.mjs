import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { onRequest as apiRequest } from "../functions/api/[[path]].js";
import {
  DEFAULT_CHURCH_ID,
  publicViewer,
  readViewerById,
  viewerCanManageCells
} from "../lib/community-access.js";

const USER_PASSWORD = "cell-manage-password-1234";

test("셀 관리 권한 계정은 셀을 추가·수정할 수 있고, 권한 부여는 소유자만 할 수 있다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const firstCellId = cellIds(sqlite)[0];

    // 1) 소유자가 "셀 관리" 권한 계정을 만든다. 사용자 관리 권한은 주지 않는다.
    const created = await callApi(env, ["community", "users"], "POST", {
      username: "cell-editor",
      displayName: "셀 편집 리더",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [firstCellId],
      canViewSensitive: true,
      canManageCells: true
    }, owner);
    assert.equal(created.status, 201);
    const editor = (await created.json()).user;
    assert.equal(editor.canManageCells, true);

    const editorViewer = await readViewerById(env, editor.id, DEFAULT_CHURCH_ID);
    assert.equal(editorViewer.canManageCells, true);
    assert.equal(editorViewer.canManageMembers, false);
    assert.equal(viewerCanManageCells(editorViewer), true);
    assert.equal(publicViewer(editorViewer).canManageUsers, false);
    assert.equal(publicViewer(editorViewer).canManageCells, true);

    // 2) 이 계정도 셀 추가·이름 변경·순서 조정을 할 수 있다.
    const newCellResponse = await callApi(env, ["cells"], "POST", { name: "셀관리자 신셀" }, editorViewer);
    assert.equal(newCellResponse.status, 201);
    const newCellId = (await newCellResponse.json()).cell.id;

    const renameResponse = await callApi(env, ["cells", newCellId], "PATCH", { name: "셀관리자 개명셀" }, editorViewer);
    assert.equal(renameResponse.status, 200);
    assert.equal((await renameResponse.json()).cell.name, "셀관리자 개명셀");

    const allCellIds = cellIds(sqlite);
    const reordered = [...allCellIds].reverse();
    const reorderResponse = await callApi(env, ["cells", "reorder"], "POST", { cellIds: reordered }, editorViewer);
    assert.equal(reorderResponse.status, 200);

    // 3) 권한 없는 계정은 셀 추가가 거부된다.
    const plainCreated = await callApi(env, ["community", "users"], "POST", {
      username: "plain-leader",
      displayName: "일반 리더",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [firstCellId],
      canViewSensitive: true
    }, owner);
    assert.equal(plainCreated.status, 201);
    const plain = (await plainCreated.json()).user;
    const plainViewer = await readViewerById(env, plain.id, DEFAULT_CHURCH_ID);
    assert.equal(viewerCanManageCells(plainViewer), false);

    const denied = await callApi(env, ["cells"], "POST", { name: "권한없는 셀" }, plainViewer);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "CELL_MANAGEMENT_REQUIRED");

    // 4) "셀 관리" 권한 부여는 소유자만 할 수 있다.
    const memberManagerCreated = await callApi(env, ["community", "users"], "POST", {
      username: "member-manager",
      displayName: "사용자 관리자",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [firstCellId],
      canManageMembers: true
    }, owner);
    assert.equal(memberManagerCreated.status, 201);
    const memberManager = (await memberManagerCreated.json()).user;
    const memberManagerViewer = await readViewerById(env, memberManager.id, DEFAULT_CHURCH_ID);

    // 하위 호환: 기존 사용자 관리 권한도 셀 관리를 허용한다.
    assert.equal(viewerCanManageCells(memberManagerViewer), true);

    const deniedGrant = await callApi(env, ["community", "users", plain.id], "PATCH", {
      canManageCells: true
    }, memberManagerViewer);
    assert.equal(deniedGrant.status, 403);
    assert.equal((await deniedGrant.json()).code, "CELL_MANAGE_GRANT_DENIED");

    // 5) 소유자가 권한을 해제하면 다시 셀을 만들 수 없다.
    const revoked = await callApi(env, ["community", "users", editor.id], "PATCH", {
      canManageCells: false
    }, owner);
    assert.equal(revoked.status, 200);
    assert.equal((await revoked.json()).user.canManageCells, false);

    const revokedViewer = await readViewerById(env, editor.id, DEFAULT_CHURCH_ID);
    const deniedAfterRevoke = await callApi(env, ["cells"], "POST", { name: "해제 후 생성 시도" }, revokedViewer);
    assert.equal(deniedAfterRevoke.status, 403);
    assert.equal((await deniedAfterRevoke.json()).code, "CELL_MANAGEMENT_REQUIRED");
  } finally {
    sqlite.close();
  }
});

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
    SESSION_SECRET: "cell-manage-session-secret-at-least-32-characters"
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
