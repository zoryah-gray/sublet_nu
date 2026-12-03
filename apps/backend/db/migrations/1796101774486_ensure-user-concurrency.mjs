// ensure_user() concurrency fixes (replaces 1796101774482's body; grants are kept
// by CREATE OR REPLACE):
//
// - Two calls for the same new sub (a Cognito retry overlapping the first call, or
//   HANDOFF 2's parallel first-login requests) can both pass the existing-sub
//   check and insert together. Postgres may check users_email_key or
//   users_display_name_key before the ON CONFLICT (cognito_sub) arbiter, so the
//   loser saw a unique violation instead of DO NOTHING: a false account conflict.
//   On any unique violation it now re-reads its own sub first and returns that row.
// - display_name retries go from 3 to 10: 5 users with one name base signing up
//   at once exhausted 3. statement_timeout still bounds the total.
//
// down restores 1796101774482's body.
//
// RULE: migrations use pgm.sql(...) only — never the pgm.createTable()-style DSL.

export const shorthands = undefined;

/** ensure_user's CREATE OR REPLACE. Input: display_name retry limit, whether to re-read the sub on a violation. */
const ensureUserSql = ({ maxRetries, recheckOwnSub }) => `
  CREATE OR REPLACE FUNCTION ensure_user(p_sub uuid, p_email text, p_full_name text) RETURNS uuid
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
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;${recheckOwnSub ? `
        -- READ COMMITTED: this new statement sees the concurrent call's committed row.
        SELECT id INTO v_id FROM users WHERE cognito_sub = p_sub;
        IF FOUND THEN
          RETURN v_id;
        END IF;` : ''}
        IF v_constraint IS DISTINCT FROM 'users_display_name_key' OR v_retries >= ${maxRetries} THEN
          RAISE;
        END IF;
        v_retries := v_retries + 1;
      END;
    END LOOP;
  END
  $$;
`;

export const up = (pgm) => {
  pgm.sql(ensureUserSql({ maxRetries: 10, recheckOwnSub: true }));
};

export const down = (pgm) => {
  pgm.sql(ensureUserSql({ maxRetries: 3, recheckOwnSub: false }));
};
