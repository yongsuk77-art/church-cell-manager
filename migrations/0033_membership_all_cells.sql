-- "전체 셀" 옵션: 켠 계정은 교회 전체 셀(앞으로 만들어지는 셀 포함)을 담당 셀로 본다.
ALTER TABLE church_memberships
  ADD COLUMN all_cells INTEGER NOT NULL DEFAULT 0 CHECK (all_cells IN (0, 1));
