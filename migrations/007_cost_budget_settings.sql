-- 007_cost_budget_settings.sql: the monthly cost budget set by an ADMIN from the dashboard.
--
-- Append only: every change is a new row (who and when), and the newest row is the one in force.
-- No row at all means the env defaults apply. A row with a NULL budget_usd means an ADMIN turned the
-- budget off, which overrides the env default.
--
-- Forward only.

-- migrate:up

CREATE TABLE cost_budget_settings (
  id               bigserial     PRIMARY KEY,
  budget_usd       numeric(12,2) CHECK (budget_usd > 0),
  warning_percent  numeric(5,2)  NOT NULL CHECK (warning_percent > 0 AND warning_percent <= 100),
  changed_by       text          NOT NULL,
  changed_at       timestamptz   NOT NULL DEFAULT now()
);
