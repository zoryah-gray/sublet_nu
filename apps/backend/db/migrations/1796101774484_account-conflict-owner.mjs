// account_conflict_owner(email): which users row holds this email, for triaging a
// users_email_key conflict (ADR 10). Returns the sub and whether it's soft-deleted,
// never the email, so callers can log the result.
//
// - In Postgres because its callers span ADR 11's language boundary: the Python
//   trigger now, the TypeScript API's 409 path in HANDOFF 2.
// - SECURITY INVOKER: app_user already has SELECT on users, so this grants nothing new.
//
// RULE: migrations use pgm.sql(...) only — never the pgm.createTable()-style DSL.

export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    CREATE FUNCTION account_conflict_owner(p_email text)
    RETURNS TABLE (cognito_sub uuid, is_deleted boolean)
    LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
    AS $$
      SELECT u.cognito_sub, u.deleted_at IS NOT NULL
      FROM users u
      WHERE u.email = lower(p_email)
    $$;
    REVOKE EXECUTE ON FUNCTION account_conflict_owner(text) FROM PUBLIC;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION account_conflict_owner(text) TO app_user';
      END IF;
    END $$;
  `);
};

export const down = (pgm) => {
  pgm.sql('DROP FUNCTION account_conflict_owner(text);');
};
