// users.campus_id, EXPAND step (.claude/docs/migrations.md). Real users exist, so
// unlike cognito_sub (1793519637032) this can't be a one-step NOT NULL column:
//   1. add nullable, with the FK (validating an all-NULL column is a no-op scan);
//   2. backfill from the email domain;
//   3. pre-flight: every existing row must have matched a campus, or fail readably;
// SET NOT NULL is the CONTRACT step, in a later PR, after post_confirmation.py
// writes campus_id through ensure_user(). Until then the deployed trigger still
// inserts without it, which is why the column stays nullable here.
//
// campus_for_email() is the one copy of the domain rule (mirrors pre_sign_up.py):
// exact domain, or a subdomain when the campus allows them. The longest matching
// domain wins, so a future campus row for a subdomain beats its parent.
//
// RULE: migrations use pgm.sql(...) only — never the pgm.createTable()-style DSL.

export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    SET LOCAL lock_timeout = '5s';

    CREATE FUNCTION campus_for_email(p_email text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public
    AS $$
      SELECT c.id
      FROM campuses c
      CROSS JOIN LATERAL (SELECT lower(split_part(p_email, '@', 2)) AS domain) d
      WHERE d.domain = c.email_domain
         OR (c.allows_subdomains AND right(d.domain, length(c.email_domain) + 1) = '.' || c.email_domain)
      ORDER BY length(c.email_domain) DESC
      LIMIT 1
    $$;
    REVOKE EXECUTE ON FUNCTION campus_for_email(text) FROM PUBLIC;

    ALTER TABLE users ADD COLUMN campus_id uuid
      CONSTRAINT users_campus_id_fkey REFERENCES campuses(id) ON DELETE RESTRICT;

    UPDATE users SET campus_id = campus_for_email(email) WHERE campus_id IS NULL;

    -- Domains only in the message: the rest of an email is PII.
    DO $$
    DECLARE
      unmatched bigint;
      domains text;
    BEGIN
      SELECT count(*), string_agg(DISTINCT split_part(email, '@', 2), ', ')
      INTO unmatched, domains
      FROM users WHERE campus_id IS NULL;
      IF unmatched > 0 THEN
        RAISE EXCEPTION '% users row(s) match no campus (domains: %). Add a campuses row for each domain, then re-run.', unmatched, domains;
      END IF;
    END $$;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION campus_for_email(text) TO app_user';
      END IF;
    END $$;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    SET LOCAL lock_timeout = '5s';
    ALTER TABLE users DROP COLUMN campus_id;
    DROP FUNCTION campus_for_email(text);
  `);
};
