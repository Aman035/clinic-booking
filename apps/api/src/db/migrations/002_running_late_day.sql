-- A delay only applies to the day it was set. Without this, "running 20 min late" set on
-- Monday would still show on Tuesday's links.
ALTER TABLE doctors ADD COLUMN running_late_set_at timestamptz;
