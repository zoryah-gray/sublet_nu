// Campuses: which email domains belong to which school, and where its listings may be.
//
// - email_domain + allows_subdomains mirror functions/auth/pre_sign_up.py's
//   ALLOWED_DOMAINS: northwestern.edu also matches u./alum. subdomains, gmail.com
//   matches exactly. The gmail.com row is the dev environment's campus (dev's
//   PreSignUp only admits Gmail); migrations can't tell environments apart, so it
//   exists everywhere and stays unused in prod, where PreSignUp rejects Gmail.
// - campus_coordinate_bounds replaces sublets_coordinates_valid. A CHECK can't
//   look up the owner's campus, so the bounds check moves to the repository
//   (db/repositories/campuses.ts). A campus may have several boxes; a point is
//   valid inside any of them. Seed values are the dropped CHECK's literals.
// - sublets_coordinates_sane keeps the part of the old CHECK that holds on every
//   campus: a non-empty point inside ±90/±180. That still rejects NaN (NaN is
//   never BETWEEN anything) and EMPTY, which would corrupt any distance query
//   (.claude/docs/data-validation.md: the DB keeps invariants every writer must
//   obey). Wrapped input (95°N stored as 85°N) can't be seen here; the repository
//   checks raw lat/lng before building the point.
// - down re-adds the old CHECK only after a pre-flight: rows added under
//   per-campus bounds may sit outside the Chicagoland box.
//
// RULE: migrations use pgm.sql(...) only — never the pgm.createTable()-style DSL.

export const shorthands = undefined;

export const up = (pgm) => {
  pgm.sql(`
    SET LOCAL lock_timeout = '5s';

    CREATE TABLE campuses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL,
      email_domain text NOT NULL,
      allows_subdomains boolean NOT NULL DEFAULT false,
      CONSTRAINT campuses_email_domain_key UNIQUE (email_domain),
      CONSTRAINT campuses_email_domain_lowercase CHECK (email_domain = lower(email_domain))
    );

    CREATE TABLE campus_coordinate_bounds (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      campus_id uuid NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
      min_lat numeric NOT NULL,
      max_lat numeric NOT NULL,
      min_lng numeric NOT NULL,
      max_lng numeric NOT NULL,
      CONSTRAINT campus_coordinate_bounds_lat_valid CHECK (min_lat >= -90 AND max_lat <= 90 AND min_lat < max_lat),
      CONSTRAINT campus_coordinate_bounds_lng_valid CHECK (min_lng >= -180 AND max_lng <= 180 AND min_lng < max_lng)
    );
    CREATE INDEX campus_coordinate_bounds_campus_id_idx ON campus_coordinate_bounds (campus_id);

    INSERT INTO campuses (name, email_domain, allows_subdomains) VALUES
      ('Northwestern University', 'northwestern.edu', true),
      ('Northwestern University (dev, Gmail)', 'gmail.com', false);

    -- Chicagoland (Evanston + Chicago campus, with margin), from sublets_coordinates_valid.
    INSERT INTO campus_coordinate_bounds (campus_id, min_lat, max_lat, min_lng, max_lng)
    SELECT id, 41.6, 42.2, -88.0, -87.5 FROM campuses;

    ALTER TABLE sublets DROP CONSTRAINT sublets_coordinates_valid;
    -- Every existing row passed the stricter CHECK just dropped, so this can't fail.
    ALTER TABLE sublets ADD CONSTRAINT sublets_coordinates_sane CHECK (
      NOT ST_IsEmpty(coordinates::geometry)
      AND ST_Y(coordinates::geometry) BETWEEN -90 AND 90
      AND ST_X(coordinates::geometry) BETWEEN -180 AND 180
    );

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
        EXECUTE 'GRANT SELECT ON campuses, campus_coordinate_bounds TO app_user';
      END IF;
    END $$;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    SET LOCAL lock_timeout = '5s';

    DO $$
    DECLARE
      outside bigint;
    BEGIN
      SELECT count(*) INTO outside FROM sublets
      WHERE ST_IsEmpty(coordinates::geometry)
        OR ST_Y(coordinates::geometry) NOT BETWEEN 41.6 AND 42.2
        OR ST_X(coordinates::geometry) NOT BETWEEN -88.0 AND -87.5;
      IF outside > 0 THEN
        RAISE EXCEPTION '% sublet(s) are outside the Chicagoland box; sublets_coordinates_valid can''t be restored until they are moved or deleted.', outside;
      END IF;
    END $$;

    ALTER TABLE sublets DROP CONSTRAINT sublets_coordinates_sane;
    ALTER TABLE sublets ADD CONSTRAINT sublets_coordinates_valid CHECK (
      NOT ST_IsEmpty(coordinates::geometry)
      AND ST_Y(coordinates::geometry) BETWEEN 41.6 AND 42.2
      AND ST_X(coordinates::geometry) BETWEEN -88.0 AND -87.5
    );

    DROP TABLE campus_coordinate_bounds;
    DROP TABLE campuses;
  `);
};
