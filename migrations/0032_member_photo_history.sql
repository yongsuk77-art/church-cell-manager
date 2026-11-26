-- 사진을 바꾸거나 삭제해도 이전 사진이 사라지지 않도록 교체 이력을 보관한다.
-- 사진 원본은 R2(PHOTOS)에 그대로 남고, 이 테이블이 member별 과거 photo_key를 가리킨다.
CREATE TABLE IF NOT EXISTS member_photo_history (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  photo_key TEXT NOT NULL,
  content_type TEXT DEFAULT '',
  byte_size INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  replaced_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS member_photo_history_member_idx
  ON member_photo_history (member_id, replaced_at DESC);
