import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { onRequest as apiRequest } from "../functions/api/[[path]].js";
import { DEFAULT_CHURCH_ID, readViewerById } from "../lib/community-access.js";

const USER_PASSWORD = "photo-history-password-1234";

// 사진 키가 밀리초 단위로 생성되므로 연속 업로드가 같은 키가 되지 않도록 시계를 forwards 한다.
const realNow = Date.now.bind(Date);
let photoClock = realNow();
Date.now = () => (photoClock += 1000);

test("replacing a photo archives the previous one and restore swaps them back", async () => {
  const sqlite = createDatabase();
  const r2 = createR2();
  const env = createEnv(sqlite, r2);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    insertMember(sqlite, "photo-member", firstCellId(sqlite), "사진성도");

    const first = await uploadPhoto(env, owner, "photo-member", "first.png", "first-photo-bytes");
    assert.equal(first.status, 200);
    const firstKey = (await first.json()).photoKey;
    assert.match(firstKey, /^members\/photo-member\/\d+-first\.png$/);
    assert.equal(memberPhotoKey(sqlite, "photo-member"), firstKey);

    let list = await callApi(env, ["members", "photo-member", "photos"], "GET", undefined, owner);
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).photos, []);

    const second = await uploadPhoto(env, owner, "photo-member", "second.png", "second-photo-bytes");
    assert.equal(second.status, 200);
    const secondKey = (await second.json()).photoKey;
    assert.equal(memberPhotoKey(sqlite, "photo-member"), secondKey);
    assert.ok(r2.store.has(firstKey), "replaced photo object must stay in R2");

    list = await callApi(env, ["members", "photo-member", "photos"], "GET", undefined, owner);
    assert.equal(list.status, 200);
    const photos = (await list.json()).photos;
    assert.equal(photos.length, 1);
    assert.equal(photos[0].photoKey, firstKey);
    assert.equal(photos[0].photoUrl, `/api/photos/${encodeURIComponent(firstKey)}`);
    assert.ok(photos[0].replacedAt);

    const archivedRead = await callApi(env, ["photos", ...firstKey.split("/")], "GET", undefined, owner);
    assert.equal(archivedRead.status, 200);
    assert.equal(await archivedRead.text(), "first-photo-bytes");

    const restored = await callApi(env, ["members", "photo-member", "photos", "restore"], "POST", {
      historyId: photos[0].id
    }, owner);
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).photoKey, firstKey);
    assert.equal(memberPhotoKey(sqlite, "photo-member"), firstKey);

    list = await callApi(env, ["members", "photo-member", "photos"], "GET", undefined, owner);
    const afterRestore = (await list.json()).photos;
    assert.equal(afterRestore.length, 1);
    assert.equal(afterRestore[0].photoKey, secondKey, "current photo becomes history on restore");

    const replay = await callApi(env, ["members", "photo-member", "photos", "restore"], "POST", {
      historyId: photos[0].id
    }, owner);
    assert.equal(replay.status, 404);
    assert.equal((await replay.json()).code, "PHOTO_HISTORY_NOT_FOUND");

    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'member.photo.restore'").get().count,
      1
    );
  } finally {
    sqlite.close();
  }
});

test("clearing a photo via PATCH archives it, and other-cell leaders cannot see archived photos", async () => {
  const sqlite = createDatabase();
  const r2 = createR2();
  const env = createEnv(sqlite, r2);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cells = sqlite.prepare(
      "SELECT id FROM cells WHERE church_id = ? ORDER BY sort_order, name"
    ).all(DEFAULT_CHURCH_ID);
    insertMember(sqlite, "photo-member", cells[0].id, "사진성도");

    const uploaded = await uploadPhoto(env, owner, "photo-member", "only.png", "only-photo-bytes");
    const onlyKey = (await uploaded.json()).photoKey;

    const patched = await callApi(env, ["members", "photo-member"], "PATCH", { photoKey: "" }, owner);
    assert.equal(patched.status, 200);
    assert.equal(memberPhotoKey(sqlite, "photo-member"), "");
    assert.ok(r2.store.has(onlyKey), "cleared photo object must stay in R2");

    const list = await callApi(env, ["members", "photo-member", "photos"], "GET", undefined, owner);
    const photos = (await list.json()).photos;
    assert.equal(photos.length, 1);
    assert.equal(photos[0].photoKey, onlyKey);

    const joinResponse = await callApi(env, ["public", "join"], "POST", {
      churchId: DEFAULT_CHURCH_ID,
      username: "photo.leader",
      displayName: "Photo Leader",
      password: USER_PASSWORD
    }, null);
    assert.equal(joinResponse.status, 201);
    const user = sqlite.prepare("SELECT id FROM app_users WHERE username = 'photo.leader'").get();
    const approval = await callApi(env, ["community", "users", user.id], "PATCH", {
      status: "active",
      role: "cell_leader",
      canViewSensitive: false,
      canEdit: true,
      cellIds: [cells[1].id]
    }, owner);
    assert.equal(approval.status, 200);

    const leader = await readViewerById(env, user.id, DEFAULT_CHURCH_ID);
    const deniedList = await callApi(env, ["members", "photo-member", "photos"], "GET", undefined, leader);
    assert.equal(deniedList.status, 403);

    const deniedRead = await callApi(env, ["photos", ...onlyKey.split("/")], "GET", undefined, leader);
    assert.equal(deniedRead.status, 404);
  } finally {
    sqlite.close();
  }
});

test("deleting an archived photo removes the history row and its R2 object", async () => {
  const sqlite = createDatabase();
  const r2 = createR2();
  const env = createEnv(sqlite, r2);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    const cells = sqlite.prepare(
      "SELECT id FROM cells WHERE church_id = ? ORDER BY sort_order, name"
    ).all(DEFAULT_CHURCH_ID);
    insertMember(sqlite, "photo-member", cells[0].id, "사진성도");

    const first = await uploadPhoto(env, owner, "photo-member", "first.png", "first-photo-bytes");
    const firstKey = (await first.json()).photoKey;
    const second = await uploadPhoto(env, owner, "photo-member", "second.png", "second-photo-bytes");
    const secondKey = (await second.json()).photoKey;

    let list = await callApi(env, ["members", "photo-member", "photos"], "GET", undefined, owner);
    const photos = (await list.json()).photos;
    assert.equal(photos.length, 1);
    assert.equal(photos[0].photoKey, firstKey);

    // 다른 셀 리더는 이전 사진을 삭제할 수 없다.
    const joinResponse = await callApi(env, ["public", "join"], "POST", {
      churchId: DEFAULT_CHURCH_ID,
      username: "photo.deleter",
      displayName: "Photo Deleter",
      password: USER_PASSWORD
    }, null);
    assert.equal(joinResponse.status, 201);
    const user = sqlite.prepare("SELECT id FROM app_users WHERE username = 'photo.deleter'").get();
    const approval = await callApi(env, ["community", "users", user.id], "PATCH", {
      status: "active",
      role: "cell_leader",
      canViewSensitive: true,
      canEdit: true,
      cellIds: [cells[1].id]
    }, owner);
    assert.equal(approval.status, 200);
    const leader = await readViewerById(env, user.id, DEFAULT_CHURCH_ID);
    const deniedDelete = await callApi(env, ["members", "photo-member", "photos", photos[0].id], "DELETE", undefined, leader);
    assert.equal(deniedDelete.status, 403);
    assert.ok(r2.store.has(firstKey), "denied delete must not touch R2");

    const removed = await callApi(env, ["members", "photo-member", "photos", photos[0].id], "DELETE", undefined, owner);
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).ok, true);

    list = await callApi(env, ["members", "photo-member", "photos"], "GET", undefined, owner);
    assert.deepEqual((await list.json()).photos, []);
    assert.ok(!r2.store.has(firstKey), "deleted archived photo object must leave R2");
    assert.ok(r2.store.has(secondKey), "current photo object must stay");
    assert.equal(memberPhotoKey(sqlite, "photo-member"), secondKey);

    const replay = await callApi(env, ["members", "photo-member", "photos", photos[0].id], "DELETE", undefined, owner);
    assert.equal(replay.status, 404);
    assert.equal((await replay.json()).code, "PHOTO_HISTORY_NOT_FOUND");

    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'member.photo.history.delete'").get().count,
      1
    );
  } finally {
    sqlite.close();
  }
});

test("photo upload and listing keep working when the history table is missing", async () => {
  const sqlite = createDatabase();
  sqlite.exec("DROP TABLE member_photo_history");
  const r2 = createR2();
  const env = createEnv(sqlite, r2);
  try {
    const owner = await readViewerById(env, "owner", DEFAULT_CHURCH_ID);
    insertMember(sqlite, "photo-member", firstCellId(sqlite), "사진성도");

    const first = await uploadPhoto(env, owner, "photo-member", "a.png", "a-bytes");
    assert.equal(first.status, 200);
    const second = await uploadPhoto(env, owner, "photo-member", "b.png", "b-bytes");
    assert.equal(second.status, 200);
    assert.equal(memberPhotoKey(sqlite, "photo-member"), (await second.json()).photoKey);

    const list = await callApi(env, ["members", "photo-member", "photos"], "GET", undefined, owner);
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).photos, []);

    const restore = await callApi(env, ["members", "photo-member", "photos", "restore"], "POST", {
      historyId: "anything"
    }, owner);
    assert.equal(restore.status, 503);
    assert.equal((await restore.json()).code, "PHOTO_HISTORY_UNAVAILABLE");

    const remove = await callApi(env, ["members", "photo-member", "photos", "anything"], "DELETE", undefined, owner);
    assert.equal(remove.status, 503);
    assert.equal((await remove.json()).code, "PHOTO_HISTORY_UNAVAILABLE");
  } finally {
    sqlite.close();
  }
});

function firstCellId(sqlite) {
  return sqlite.prepare(
    "SELECT id FROM cells WHERE church_id = ? ORDER BY sort_order, name LIMIT 1"
  ).get(DEFAULT_CHURCH_ID).id;
}

function insertMember(sqlite, id, cellId, name) {
  const now = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO members (id, cell_id, name, title, phone, photo_key, created_at, updated_at)
     VALUES (?, ?, ?, '', '', '', ?, ?)`
  ).run(id, cellId, name, now, now);
}

function memberPhotoKey(sqlite, id) {
  return sqlite.prepare("SELECT COALESCE(photo_key, '') AS photoKey FROM members WHERE id = ?")
    .get(id).photoKey;
}

function createR2() {
  const store = new Map();
  return {
    store,
    async put(key, value, options = {}) {
      let bytes;
      if (typeof value?.getReader === "function") {
        const reader = value.getReader();
        const chunks = [];
        for (;;) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          chunks.push(new Uint8Array(chunk));
        }
        bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else {
        bytes = new TextEncoder().encode(String(value ?? ""));
      }
      store.set(key, { body: bytes, contentType: options?.httpMetadata?.contentType || "image/png" });
    },
    async head(key) {
      const item = store.get(key);
      if (!item) return null;
      return {
        size: item.body.byteLength,
        httpEtag: `"${key}"`,
        httpMetadata: { contentType: item.contentType }
      };
    },
    async get(key) {
      const item = store.get(key);
      if (!item) return null;
      return {
        body: item.body,
        httpEtag: `"${key}"`,
        writeHttpMetadata(headers) {
          headers.set("Content-Type", item.contentType);
        }
      };
    },
    async delete(keyOrKeys) {
      const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
      for (const key of keys) store.delete(key);
    }
  };
}

function createDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON");
  const directory = new URL("../migrations/", import.meta.url);
  const files = readdirSync(directory).filter((name) => name.endsWith(".sql")).sort();
  for (const file of files) sqlite.exec(readFileSync(new URL(file, directory), "utf8"));
  return sqlite;
}

function createEnv(sqlite, r2) {
  return {
    DB: d1Adapter(sqlite),
    PHOTOS: r2,
    SITE_PASSWORD: "owner-password-1234",
    SESSION_SECRET: "photo-history-session-secret-at-least-32-characters"
  };
}

function uploadPhoto(env, viewer, memberId, filename, content) {
  const form = new FormData();
  form.append("photo", new File([content], filename, { type: "image/png" }));
  return apiRequest({
    request: new Request(`https://church-cell-manager.pages.dev/api/members/${memberId}/photo`, {
      method: "POST",
      headers: { "CF-IPCountry": "KR", "CF-Connecting-IP": "203.0.113.89" },
      body: form
    }),
    env,
    params: { path: ["members", memberId, "photo"] },
    data: { viewer, viewerRole: "admin" }
  });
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
