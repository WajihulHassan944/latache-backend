/**
 * A Tasker cover photo is either an uploaded Cloudinary image or one of the
 * four built-in covers the web app ships in /public/covers (client doc Dec 07).
 * Empty string means "remove".
 */
export const PREBUILT_COVERS = ['zellige', 'dunes', 'riad', 'maroon'] as const;
export const COVER_PHOTO_PATTERN = new RegExp(
  `^(https://res\.cloudinary\.com/.*|/covers/cover-(${PREBUILT_COVERS.join('|')})\.webp)?$`,
);
