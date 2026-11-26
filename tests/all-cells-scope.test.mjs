import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { onRequest as apiRequest } from "../functions/api/[[path]].js";
import {
  DEFAULT_CHURCH_ID,
  readViewerById,
  viewerAccessibleCellIds,
  viewerCanAccessCell
} from "../lib/community-access.js";

const USER_PASSWORD = "all-cells-password-1234";

test("전체 셀 계정은 새로 만든 셀도 바로 보이고, 권한 부여는 소유자만 할 수 있다", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    assert.ok(owner);
    const firstCellId = cellIds(sqlite)[0];

    // 1) 소유자는 담당 셀 없이 "전체 셀" 계정을 만들 수 있다.
    const created = await callApi(env, ["community", "users"], "POST", {
      username: "allcells-leader",
      displayName: "전체 셀 리더",
      password: USER_PASSWORD,
      role: "cell_leader",
      canViewSensitive: true,
      allCells: true
    }, owner);
    assert.equal(created.status, 201);
    const leader = (await created.json()).user;
    assert.equal(leader.allCells, true);
    assert.deepEqual(leader.cellIds, []);

    // 2) 그 계정으로 로그인하면 교회 전체 셀이 스코프에 들어온다.
    let leaderViewer = await readViewerById(env, leader.id, DEFAULT_CHURCH_ID);
    assert.equal(leaderViewer.allCells, true);
    assert.deepEqual([...viewerAccessibleCellIds(leaderViewer)].sort(), cellIds(sqlite).sort());

    // 3) 소유자가 새로 만든 셀도 "전체 셀" 계정은 즉시 보인다 (별도 부여 없음).
    const newCellResponse = await callApi(env, ["cells"], "POST", { name: "청년 99셀" }, owner);
    assert.equal(newCellResponse.status, 201);
    const newCellId = (await newCellResponse.json()).cell.id;

    leaderViewer = await readViewerById(env, leader.id, DEFAULT_CHURCH_ID);
    assert.equal(viewerCanAccessCell(leaderViewer, newCellId), true);

    const overview = await callApi(env, ["community", "overview"], "GET", undefined, leaderViewer);
    assert.equal(overview.status, 200);
    const overviewBody = await overview.json();
    assert.ok(overviewBody.cells.some((cell) => cell.id === newCellId));
    assert.equal(overviewBody.managedUsers, undefined);

    // 4) 소유자만 "전체 셀" 권한을 줄 수 있다.
    const managerCreated = await callApi(env, ["community", "users"], "POST", {
      username: "cell-manager",
      displayName: "셀 관리자",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [firstCellId],
      canManageMembers: true
    }, owner);
    assert.equal(managerCreated.status, 201);
    const manager = (await managerCreated.json()).user;
    const managerViewer = await readViewerById(env, manager.id, DEFAULT_CHURCH_ID);

    const deniedCreate = await callApi(env, ["community", "users"], "POST", {
      username: "second-allcells",
      displayName: "두 번째 전체 셀",
      password: USER_PASSWORD,
      role: "cell_leader",
      allCells: true
    }, managerViewer);
    assert.equal(deniedCreate.status, 403);
    assert.equal((await deniedCreate.json()).code, "ALL_CELLS_GRANT_DENIED");

    // 관리자가 자기 셀 담당 계정에조차 "전체 셀"은 줄 수 없다.
    const buddyCreated = await callApi(env, ["community", "users"], "POST", {
      username: "cell-buddy",
      displayName: "셀 동역자",
      password: USER_PASSWORD,
      role: "cell_leader",
      cellIds: [firstCellId]
    }, owner);
    assert.equal(buddyCreated.status, 201);
    const buddy = (await buddyCreated.json()).user;
    const deniedPatch = await callApi(env, ["community", "users", buddy.id], "PATCH", { allCells: true }, managerViewer);
    assert.equal(deniedPatch.status, 403);
    assert.equal((await deniedPatch.json()).code, "ALL_CELLS_GRANT_DENIED");

    // 5) "전체 셀"을 끄면 담당 셀을 다시 명시해야 한다.
    const missingCells = await callApi(env, ["community", "users", leader.id], "PATCH", { allCells: false }, owner);
    assert.equal(missingCells.status, 400);
    assert.equal((await missingCells.json()).code, "USER_CELL_REQUIRED");

    const switched = await callApi(env, ["community", "users", leader.id], "PATCH", {
      allCells: false,
      cellIds: [firstCellId]
    }, owner);
    assert.equal(switched.status, 200);
    assert.equal((await switched.json()).user.allCells, false);

    leaderViewer = await readViewerById(env, leader.id, DEFAULT_CHURCH_ID);
    assert.equal(leaderViewer.allCells, false);
    assert.deepEqual(leaderViewer.cellIds, [firstCellId]);
    assert.equal(viewerCanAccessCell(leaderViewer, newCellId), false);
    assert.equal(viewerCanAccessCell(leaderViewer, firstCellId), true);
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
    SESSION_SECRET: "all-cells-session-secret-at-least-32-characters"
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
