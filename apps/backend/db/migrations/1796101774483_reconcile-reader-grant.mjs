// reconcile_reader: the read-only role UsersSubsListFn logs in as.
//
// - Column-level SELECT on users (cognito_sub, deleted_at) and nothing else: the
//   reconcile query needs exactly those two, so the role can't read emails or
//   names, or write anything. app_user would have worked but keeps gaining
//   writes as the API grows; a monthly read job shouldn't inherit them.
// - The role itself is created by RoleSettingsFn (functions/migrations/role_settings.mjs)
//   as master: CREATE ROLE needs CREATEROLE, which migrator_role lacks. The grant
//   is here because migrator_role owns users.
// - On RDS (rds_iam exists) a missing role is a deploy-order mistake, so this
//   RAISEs instead of skipping: a skipped grant would be recorded as applied and
//   never retried. Run RoleSettingsFn first. Local Docker and CI have no rds_iam
//   and no role, so there it does nothing.
//
// RULE: migrations use pgm.sql(...) only — never the pgm.createTable()-style DSL.

export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reconcile_reader') THEN
        EXECUTE 'GRANT SELECT (cognito_sub, deleted_at) ON users TO reconcile_reader';
      ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rds_iam') THEN
        RAISE EXCEPTION 'reconcile_reader does not exist: deploy and invoke SubletNU-RoleSettings-<env> (RoleSettingsFn) before running this migration';
      END IF;
    END $$;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reconcile_reader') THEN
        EXECUTE 'REVOKE SELECT (cognito_sub, deleted_at) ON users FROM reconcile_reader';
      END IF;
    END $$;
  `);
};
