-- "셀 관리" 권한: 셀 추가·이름 변경·순서 조정을 사용자별로 허용한다. 사용자 관리 권한과 분리된다.
ALTER TABLE church_memberships
  ADD COLUMN can_manage_cells INTEGER NOT NULL DEFAULT 0 CHECK (can_manage_cells IN (0, 1));
