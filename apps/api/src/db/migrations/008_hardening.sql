-- Failed sign-ins per email, for a per-account limit that cannot be dodged by changing IP.
CREATE TABLE staff_login_failures (
  email_lower  text NOT NULL,
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_login_failures_idx ON staff_login_failures (email_lower, at);

-- A capacity set by hand on one slot (the board's seats control) wins over the weekly hours,
-- so the hourly generator does not quietly undo it.
ALTER TABLE slots ADD COLUMN capacity_overridden boolean NOT NULL DEFAULT false;
