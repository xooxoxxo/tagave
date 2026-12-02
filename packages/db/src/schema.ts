// Domain schema barrel — re-exports every table so '@tagave/db' and '@tagave/db/schema' imports stay unchanged.
export * from './schema/core.js';
export * from './schema/music.js';
export * from './schema/plans.js';
export * from './schema/extensions/player.js';
export * from './schema/extensions/playlists.js';
export * from './schema/extensions/mc.js';
export * from './schema/extensions/listenLinks.js';
export * from './schema/extensions/similarArtists.js';
export * from './schema/extensions/dj.js';
export * from './schema/extensions/autotagger.js';
export * from './schema/extensions/lidarr.js';
