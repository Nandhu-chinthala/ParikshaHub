-- Per-service database roles = the REAL enforcement of table ownership.
-- Run once by a superuser (docker-compose does this via /docker-entrypoint-initdb.d AFTER migrations; see scripts/db-roles.sh).
-- Passwords come from psql variables so nothing is hard-coded: psql -v app_pw=... -f roles.sql
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'svc_app')    THEN CREATE ROLE svc_app    LOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'svc_exam')   THEN CREATE ROLE svc_exam   LOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'svc_eval')   THEN CREATE ROLE svc_eval   LOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'svc_notify') THEN CREATE ROLE svc_notify LOGIN; END IF;
END $$;
ALTER ROLE svc_app    PASSWORD :'app_pw';
ALTER ROLE svc_exam   PASSWORD :'exam_pw';
ALTER ROLE svc_eval   PASSWORD :'eval_pw';
ALTER ROLE svc_notify PASSWORD :'notify_pw';

REVOKE ALL ON SCHEMA app, exam, eval, notify FROM PUBLIC;
GRANT USAGE ON SCHEMA app    TO svc_app;
GRANT USAGE ON SCHEMA exam   TO svc_exam;
GRANT USAGE ON SCHEMA eval   TO svc_eval;
GRANT USAGE ON SCHEMA notify TO svc_notify;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app    TO svc_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA exam   TO svc_exam;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA eval   TO svc_eval;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA notify TO svc_notify;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA app, exam, eval, notify TO svc_app, svc_exam, svc_eval, svc_notify;
