// messages.client_request_id: the idempotency key for "send message" (ADR 9).
//
// - Nullable, permanently: past messages have no key to backfill, and nothing
//   requires every future message to carry one. This is not an expand step.
// - UNIQUE (sender_id, client_request_id): a retried send hits ON CONFLICT and
//   returns the original row. Rows with a NULL key never conflict, because
//   Postgres treats each NULL as distinct from every other NULL in a UNIQUE check.
// - Scoped per sender, so two users' clients can't collide on the same key.
// - Plain (not CONCURRENTLY) build: no message write path exists yet, so the
//   table is empty in every environment. Switch to CREATE UNIQUE INDEX
//   CONCURRENTLY + ADD CONSTRAINT ... USING INDEX if that's no longer true.
//
// RULE: migrations use pgm.sql(...) only — never the pgm.createTable()-style DSL.

export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    SET LOCAL lock_timeout = '5s';
    ALTER TABLE messages ADD COLUMN client_request_id text;
    ALTER TABLE messages ADD CONSTRAINT messages_sender_client_request_key UNIQUE (sender_id, client_request_id);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    SET LOCAL lock_timeout = '5s';
    ALTER TABLE messages DROP CONSTRAINT messages_sender_client_request_key;
    ALTER TABLE messages DROP COLUMN client_request_id;
  `);
};
