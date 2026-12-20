-- Up Migration

ALTER TABLE users
  ADD COLUMN role text NOT NULL DEFAULT 'member'
  CONSTRAINT users_role_check CHECK (role IN ('member', 'admin'));

-- Down Migration

ALTER TABLE users DROP COLUMN role;
