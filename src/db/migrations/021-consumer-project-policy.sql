ALTER TABLE projects ADD COLUMN branch_prefix TEXT;
ALTER TABLE projects ADD COLUMN notification_policy TEXT CHECK (notification_policy IS NULL OR notification_policy IN ('full', 'metadata-only'));
