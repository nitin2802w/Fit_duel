-- Only the new local volume runs this file. Migrations use a separate owner.
\getenv runtime_password APP_DB_PASSWORD
CREATE ROLE fitduel_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD :'runtime_password';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
