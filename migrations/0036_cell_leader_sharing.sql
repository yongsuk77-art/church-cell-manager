-- 셀장 공유 모델: 다른 셀 기본 정보 열람, 자기 셀 목양 기록(기도제목·심방), 첫 로그인 비밀번호 변경 강제.
ALTER TABLE app_users
  ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
ALTER TABLE church_memberships
  ADD COLUMN can_view_other_cells INTEGER NOT NULL DEFAULT 0 CHECK (can_view_other_cells IN (0, 1));
ALTER TABLE church_memberships
  ADD COLUMN can_record_pastoral INTEGER NOT NULL DEFAULT 0 CHECK (can_record_pastoral IN (0, 1));