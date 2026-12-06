-- Long Cloudinary links are accepted by PATCH /auth/me (2048) and onboarding; widen the column to match.
ALTER TABLE "Users" ALTER COLUMN "profilePicture" TYPE VARCHAR(2048);

-- Optional photo per service (Cloudinary URL), returned to the apps as imageUrl ('' when unset).
ALTER TABLE "Services" ADD COLUMN "imageUrl" VARCHAR(1000);

-- Backfill the current catalogue with the same photos the website already shows per service
-- (apps/web features/service-catalog/lib/service-visual.ts, same matching order). Only empty rows.
UPDATE "Services" s SET "imageUrl" = CASE
  WHEN k ~* 'electric' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567574/latache/service-images/electrician.jpg'
  WHEN k ~* 'plumb' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567576/latache/service-images/plumbing.jpg'
  WHEN k ~* 'paint' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567578/latache/service-images/painting.jpg'
  WHEN k ~* 'carpent|wood' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567579/latache/service-images/carpentry.jpg'
  WHEN k ~* 'clean' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567582/latache/service-images/cleaning.jpg'
  WHEN k ~* 'mov' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567579/latache/service-images/moving.jpg'
  WHEN k ~* 'assembl|furniture' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567583/latache/service-images/assembly.jpg'
  WHEN k ~* 'tv|mount' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567584/latache/service-images/tv-mounting.jpg'
  WHEN k ~* 'handy|hammer' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567583/latache/service-images/assembly.jpg'
  WHEN k ~* 'repair|fix' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567581/latache/service-images/repair.jpg'
  WHEN k ~* 'garden|plant|lawn' THEN 'https://res.cloudinary.com/daflot6fo/image/upload/v1796567580/latache/service-images/gardening.jpg'
  ELSE NULL
END
FROM (SELECT "id", COALESCE("slug", '') || ' ' || COALESCE("name", '') AS k FROM "Services") m
WHERE m."id" = s."id" AND s."imageUrl" IS NULL;
