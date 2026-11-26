import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { onRequest as apiRequest } from "../functions/api/[[path]].js";
import { DEFAULT_CHURCH_ID, readViewerById } from "../lib/community-access.js";

const USER_PASSWORD = "cell-order-password-1234";

test("owner reorders cells and every sort_order is renumbered in the new sequence", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const before = cellRows(sqlite, DEFAULT_CHURCH_ID);
    assert.ok(before.length >= 3);
    const wanted = [...before.slice(1), before[0]];

    const response = await callApi(env, ["cells", "reorder"], "POST", {
      cellIds: wanted.map((cell) => cell.id)
    }, owner);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, count: wanted.length });

    const after = cellRows(sqlite, DEFAULT_CHURCH_ID);
    assert.deepEqual(after.map((cell) => cell.id), wanted.map((cell) => cell.id));
    assert.deepEqual(after.map((cell) => cell.sortOrder), wanted.map((_, index) => (index + 1) * 10));

    const listResponse = await callApi(env, ["cells"], "GET", undefined, owner);
    assert.equal(listResponse.status, 200);
    const list = await listResponse.json();
    assert.deepEqual(list.cells.map((cell) => cell.id), wanted.map((cell) => cell.id));

    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'cell.reorder'").get().count,
      1
    );
  } finally {
    sqlite.close();
  }
});

test("reorder rejects empty, incomplete, duplicated, or foreign cell lists", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const ids = cellRows(sqlite, DEFAULT_CHURCH_ID).map((cell) => cell.id);
    const ordersBefore = cellRows(sqlite, DEFAULT_CHURCH_ID).map((cell) => cell.sortOrder);

    const attempts = [
      { cellIds: [] },
      { cellIds: ids.slice(1) },
      { cellIds: [...ids.slice(0, ids.length - 1), ids[0], ids[0]] },
      { cellIds: [...ids.slice(0, ids.length - 1), "ghost-cell"] }
    ];
    for (const body of attempts) {
      const response = await callApi(env, ["cells", "reorder"], "POST", body, owner);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, "CELL_ORDER_INVALID");
    }

    assert.deepEqual(cellRows(sqlite, DEFAULT_CHURCH_ID).map((cell) => cell.sortOrder), ordersBefore);
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'cell.reorder'").get().count,
      0
    );
  } finally {
    sqlite.close();
  }
});

test("a cell leader without member management cannot reorder cells", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const seosanOwner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const churchResponse = await callApi(env, ["churches"], "POST", {
      name: "Cell Order Church",
      firstCellName: "1셀"
    }, seosanOwner);
    assert.equal(churchResponse.status, 201);
    const churchId = (await churchResponse.json()).church.id;
    const firstCellId = cellRows(sqlite, churchId)[0].id;

    const joinResponse = await callApi(env, ["public", "join"], "POST", {
      churchId,
      username: "order.leader",
      displayName: "Order Leader",
      password: USER_PASSWORD
    }, null);
    assert.equal(joinResponse.status, 201);
    const user = sqlite.prepare("SELECT id FROM app_users WHERE username = 'order.leader'").get();
    assert.ok(user?.id);

    const churchOwner = await readViewerById(env, "owner", churchId);
    const approvalResponse = await callApi(env, ["community", "users", user.id], "PATCH", {
      status: "active",
      role: "cell_leader",
      canViewSensitive: false,
      canEdit: true,
      cellIds: [firstCellId]
    }, churchOwner);
    assert.equal(approvalResponse.status, 200);

    const leader = await readViewerById(env, user.id, churchId);
    assert.equal(leader.canManageMembers, false);

    const denied = await callApi(env, ["cells", "reorder"], "POST", {
      cellIds: cellRows(sqlite, churchId).map((cell) => cell.id).reverse()
    }, leader);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "CELL_MANAGEMENT_REQUIRED");
  } finally {
    sqlite.close();
  }
});

test("a new numbered cell is placed next to its siblings instead of at the end", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const seosanOwner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const churchResponse = await callApi(env, ["churches"], "POST", {
      name: "Order Placement Church",
      firstCellName: "청년 1셀"
    }, seosanOwner);
    assert.equal(churchResponse.status, 201);
    const churchId = (await churchResponse.json()).church.id;
    const owner = await readViewerById(env, "owner", churchId);

    insertCell(sqlite, churchId, "cell-order-y7", "청년 7셀", 20);
    assert.deepEqual(cellNames(sqlite, churchId), ["청년 1셀", "청년 7셀", "새가족", "기타"]);

    const eight = await callApi(env, ["cells"], "POST", { name: "청년 8셀" }, owner);
    assert.equal(eight.status, 201);
    const eightCell = (await eight.json()).cell;
    assert.ok(eightCell.sortOrder > 20 && eightCell.sortOrder < 900);
    assert.deepEqual(cellNames(sqlite, churchId), ["청년 1셀", "청년 7셀", "청년 8셀", "새가족", "기타"]);

    const second = await callApi(env, ["cells"], "POST", { name: "청년 2셀" }, owner);
    assert.equal(second.status, 201);
    const secondCell = (await second.json()).cell;
    const siblingOrders = cellRows(sqlite, churchId).map((cell) => cell.sortOrder);
    assert.ok(secondCell.sortOrder > 10 && secondCell.sortOrder < 20);
    assert.deepEqual(cellNames(sqlite, churchId), ["청년 1셀", "청년 2셀", "청년 7셀", "청년 8셀", "새가족", "기타"]);
    assert.equal(new Set(siblingOrders).size, siblingOrders.length);

    const unnumberedMax = Math.max(...cellRows(sqlite, churchId).map((cell) => cell.sortOrder));
    const unnumbered = await callApi(env, ["cells"], "POST", { name: "청년부 기도팀" }, owner);
    assert.equal(unnumbered.status, 201);
    assert.equal((await unnumbered.json()).cell.sortOrder, unnumberedMax + 10);
  } finally {
    sqlite.close();
  }
});

test("creating a numbered cell renumbers every cell when there is no gap left", async () => {
  const sqlite = createDatabase();
  const env = createEnv(sqlite);
  try {
    const seosanOwner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const churchResponse = await callApi(env, ["churches"], "POST", {
      name: "Tight Order Church",
      firstCellName: "청년 1셀"
    }, seosanOwner);
    assert.equal(churchResponse.status, 201);
    const churchId = (await churchResponse.json()).church.id;
    const owner = await readViewerById(env, "owner", churchId);

    const systemCells = cellRows(sqlite, churchId).filter((cell) => cell.name !== "청년 1셀");
    sqlite.prepare("UPDATE cells SET sort_order = ? WHERE id = ?").run(11, systemCells[0].id);
    sqlite.prepare("UPDATE cells SET sort_order = ? WHERE id = ?").run(12, systemCells[1].id);
    assert.deepEqual(cellNames(sqlite, churchId), ["청년 1셀", "새가족", "기타"]);

    const created = await callApi(env, ["cells"], "POST", { name: "청년 2셀" }, owner);
    assert.equal(created.status, 201);
    assert.equal((await created.json()).cell.sortOrder, 20);

    const rows = cellRows(sqlite, churchId);
    assert.deepEqual(rows.map((row) => row.name), ["청년 1셀", "청년 2셀", "새가족", "기타"]);
    assert.deepEqual(rows.map((row) => row.sortOrder), [10, 20, 30, 40]);
  } finally {
    sqlite.close();
  }
});

function cellRows(sqlite, churchId) {
  return sqlite.prepare(
    "SELECT id, name, sort_order AS sortOrder FROM cells WHERE church_id = ? ORDER BY sort_order, name"
  ).all(churchId);
}

function cellNames(sqlite, churchId) {
  return cellRows(sqlite, churchId).map((cell) => cell.name);
}

function insertCell(sqlite, churchId, id, name, sortOrder) {
  const now = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO cells (id, name, meta, gender, sort_order, created_at, updated_at, church_id, is_system)
     VALUES (?, ?, '', '', ?, ?, ?, ?, 0)`
  ).run(id, name, sortOrder, now, now, churchId);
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
    SESSION_SECRET: "cell-order-session-secret-at-least-32-characters"
  };
}

function callApi(env, path, method, body, viewer) {
  return apiRequest({
    request: request(`/api/${path.join("/")}`, method, body),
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
