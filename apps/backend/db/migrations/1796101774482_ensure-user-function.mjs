// ensure_user(): find-or-create a users row by Cognito sub, in one place for
// every caller (the PostConfirmation trigger now, the API in HANDOFF 2).
//
// - Existing sub: returns its id, deleted or not. Authorization (deleted_at,
//   bans) is the caller's job; this only resolves identity.
// - New sub: campus from campus_for_email() (no match: SQLSTATE SNU01), then the
//   display name ported from post_confirmation.py: lowercased email local part,
//   trailing digits stripped (all digits: kept), else that base plus the smallest
//   free suffix >= 2. The LIKE count only bounds the suffix search.
// - ON CONFLICT (cognito_sub) DO NOTHING makes repeat and concurrent calls for
//   one sub return the same row.
// - A users_display_name_key violation (two new users racing for one name) is
//   retried with a fresh name, up to 3 times. Any other unique violation, e.g.
//   users_email_key (the same email under another sub), is re-raised for the
//   caller to treat as an account conflict (ADR 10).
// - SECURITY INVOKER: runs with the caller's own grants (app_user: SELECT and
//   INSERT on users). The pinned search_path stops a caller's search_path from
//   swapping in a look-alike users or campuses table.
//
// RULE: migrations use pgm.sql(...) only — never the pgm.createTable()-style DSL.

export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    CREATE FUNCTION ensure_user(p_sub uuid, p_email text, p_full_name text) RETURNS uuid
    LANGUAGE plpgsql SECURITY INVOKER SET search_path = public
    AS $$
    DECLARE
      v_id uuid;
      v_campus uuid;
      v_local text;
      v_base text;
      v_name text;
      v_constraint text;
      v_retries int := 0;
    BEGIN
      IF p_sub IS NULL OR p_email IS NULL THEN
        RAISE EXCEPTION 'ensure_user needs a sub and an email' USING ERRCODE = 'null_value_not_allowed';
      END IF;

      SELECT id INTO v_id FROM users WHERE cognito_sub = p_sub;
      IF FOUND THEN
        RETURN v_id;
      END IF;

      v_campus := campus_for_email(p_email);
      IF v_campus IS NULL THEN
        RAISE EXCEPTION 'No campus matches this email domain' USING ERRCODE = 'SNU01';
      END IF;

      v_local := split_part(lower(p_email), '@', 1);
      v_base := coalesce(nullif(regexp_replace(v_local, '[0-9]+$', ''), ''), v_local);

      LOOP
        IF NOT EXISTS (SELECT 1 FROM users WHERE display_name = v_base) THEN
          v_name := v_base;
        ELSE
          SELECT v_base || s INTO v_name
          FROM generate_series(
            2,
            2 + (SELECT count(*) FROM users
                 WHERE display_name LIKE replace(replace(replace(v_base, '!', '!!'), '%', '!%'), '_', '!_') || '%' ESCAPE '!')::int
          ) AS s
          WHERE NOT EXISTS (SELECT 1 FROM users WHERE display_name = v_base || s)
          ORDER BY s
          LIMIT 1;
        END IF;

        BEGIN
          INSERT INTO users (cognito_sub, email, display_name, full_name, campus_id)
          VALUES (p_sub, lower(p_email), v_name, nullif(btrim(p_full_name), ''), v_campus)
          ON CONFLICT (cognito_sub) DO NOTHING
          RETURNING id INTO v_id;
          IF v_id IS NULL THEN
            SELECT id INTO v_id FROM users WHERE cognito_sub = p_sub;
          END IF;
          RETURN v_id;
        EXCEPTION WHEN unique_violation THEN
          GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
          IF v_constraint IS DISTINCT FROM 'users_display_name_key' OR v_retries >= 3 THEN
            RAISE;
          END IF;
          v_retries := v_retries + 1;
        END;
      END LOOP;
    END
    $$;
    REVOKE EXECUTE ON FUNCTION ensure_user(uuid, text, text) FROM PUBLIC;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION ensure_user(uuid, text, text) TO app_user';
      END IF;
    END $$;
  `);
};

export const down = (pgm) => {
  pgm.sql(`DROP FUNCTION ensure_user(uuid, text, text);`);
};
