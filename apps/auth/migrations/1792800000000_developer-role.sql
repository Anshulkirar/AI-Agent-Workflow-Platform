-- Up Migration

ALTER TABLE memberships DROP CONSTRAINT memberships_role_check;
ALTER TABLE invitations DROP CONSTRAINT invitations_role_check;

-- Until now "member" could build agents and workflows. That is now "developer", so existing
-- members and open invitations move there and nobody silently loses access.
UPDATE memberships SET role = 'developer' WHERE role = 'member';
UPDATE invitations SET role = 'developer' WHERE role = 'member';

ALTER TABLE memberships ADD CONSTRAINT memberships_role_check
  CHECK (role IN ('owner', 'admin', 'developer', 'member', 'viewer'));
ALTER TABLE invitations ADD CONSTRAINT invitations_role_check
  CHECK (role IN ('admin', 'developer', 'member', 'viewer'));

-- Down Migration

ALTER TABLE memberships DROP CONSTRAINT memberships_role_check;
ALTER TABLE invitations DROP CONSTRAINT invitations_role_check;

UPDATE memberships SET role = 'member' WHERE role = 'developer';
UPDATE invitations SET role = 'member' WHERE role = 'developer';

ALTER TABLE memberships ADD CONSTRAINT memberships_role_check
  CHECK (role IN ('owner', 'admin', 'member', 'viewer'));
ALTER TABLE invitations ADD CONSTRAINT invitations_role_check
  CHECK (role IN ('admin', 'member', 'viewer'));
