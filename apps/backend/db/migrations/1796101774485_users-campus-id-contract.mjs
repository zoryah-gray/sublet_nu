// users.campus_id, CONTRACT step (.claude/docs/migrations.md). The expand step was
// 1796101774480. CI deploys the trigger that writes campus_id through ensure_user()
// before this runs, so no new NULL can appear meanwhile.
//
// Re-backfills rows the old trigger inserted after the expand deploy, then fails
// readably (domains only) if any row still has no campus.
//
// Plain SET NOT NULL, not the validated-CHECK pattern: MigrationRunnerFn runs every
// pending migration in one transaction, where ADD CONSTRAINT's lock is held until
// commit, so the CHECK steps wouldn't shorten the lock. SET NOT NULL's own scan
// holds it for milliseconds at the current users count.
//
// RULE: migrations use pgm.sql(...) only — never the pgm.createTable()-style DSL.

export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    SET LOCAL lock_timeout = '5s';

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

    ALTER TABLE users ALTER COLUMN campus_id SET NOT NULL;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    SET LOCAL lock_timeout = '5s';
    ALTER TABLE users ALTER COLUMN campus_id DROP NOT NULL;
  `);
};
