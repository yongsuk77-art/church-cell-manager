-- "기본 정보 뷰" 권한: 이름·전화·나이·성별만 보여주고 생년월일·주소·집전화·등록일·사진·심방 내역은 가린다.
ALTER TABLE church_memberships
  ADD COLUMN can_view_contact INTEGER NOT NULL DEFAULT 0 CHECK (can_view_contact IN (0, 1));