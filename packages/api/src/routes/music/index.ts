import type { FastifyInstance } from 'fastify';
import { createAlbumMoveRoutes } from './albumMoves.js';
import { createAlbumRoutes } from './albums.js';
import { createAlbumSplitRoutes } from './albumSplits.js';
import { createArtistsRoutes } from './artists.js';
import { createBatchRoutes } from './batches.js';
import { createBulkRoutes } from './bulk.js';
import { createCollectionRoutes } from './collection.js';
import { createDeletionRoutes } from './deletions.js';
import { createFieldLocksRoutes } from './fieldLocks.js';
import { createFingerprintRoutes } from './fingerprint.js';
import { createFlacUpgradeRoutes } from './flacUpgrade.js';
import { createGapRoutes } from './gaps.js';
import { createIdentifyRoutes } from './identify.js';
import { createLibraryRoutes } from './library.js';
import { createMusicFolderInternalRoutes, createMusicFolderRoutes } from './musicFolder.js';
import { createNamingRoutes } from './naming.js';
import { createQueueRoutes } from './queue.js';
import { createReviewMatchesRoutes } from './reviewMatches.js';
import { createReviewRoutes } from './reviews.js';
import { createSimilarArtistsRoutes } from './similarArtists.js';
import { createTagPlansRoutes } from './tagPlans.js';
import { createViewRoutes } from './views.js';
import { createHomeRoutes } from './home.js';
import { createCreditsRoutes } from './credits.js';
import { createLabelsRoutes } from './labels.js';
import { createSidecarRoutes } from './sidecars.js';
import { createIntegrityRoutes } from './integrity.js';
import { createPocketIndexRoutes } from './pocketIndex.js';

/** Updater-signed music-folder internal routes mounted on the root instance. */
export function registerMusicInternalRoutes(app: FastifyInstance): void {
  app.register(createMusicFolderInternalRoutes, { prefix: '/api/v1' });
}

/** Session-authenticated music archive routes. */
export function registerMusicRoutes(instance: FastifyInstance): void {
  // Library settings & scan roots
  instance.register(createLibraryRoutes, { prefix: '/api/v1/libraries' });
  // Reviews, listens, clippings (REV-1..3)
  instance.register(createReviewRoutes, { prefix: '/api/v1' });
  // Saved grid views (BRW-1)
  instance.register(createViewRoutes, { prefix: '/api/v1' });
  // Bulk actions on a grid selection (§14.2)
  instance.register(createBulkRoutes, { prefix: '/api/v1' });
  instance.register(createMusicFolderRoutes, { prefix: '/api/v1' });
  // Album browse, detail, editions, and mutations
  instance.register(createAlbumRoutes, { prefix: '/api/v1' });
  // Field locks and history (M2)
  instance.register(createFieldLocksRoutes, { prefix: '/api/v1' });
  // Review queue, matches, and accept batches
  instance.register(createQueueRoutes, { prefix: '/api/v1' });
  instance.register(createReviewMatchesRoutes, { prefix: '/api/v1' });
  instance.register(createBatchRoutes, { prefix: '/api/v1' });
  // Gaps, their three-way decisions and the Tasks list (0032)
  instance.register(createGapRoutes, { prefix: '/api/v1' });
  // Collection (COL-1, GAP-3)
  instance.register(createCollectionRoutes, { prefix: '/api/v1' });
  // Identify triage + coverage metrics (XO-309) & fingerprinting
  instance.register(createIdentifyRoutes, { prefix: '/api/v1' });
  instance.register(createFingerprintRoutes, { prefix: '/api/v1' });
  // Artists (canonical + unresolved, enrichment, follow) (XO-310) & similar artists
  instance.register(createArtistsRoutes, { prefix: '/api/v1' });
  instance.register(createSimilarArtistsRoutes, { prefix: '/api/v1' });
  // Tag plans (M2)
  instance.register(createTagPlansRoutes, { prefix: '/api/v1/libraries/:libraryId' });
  // Deleting songs and albums, FLAC upgrades, splits, moves, and naming rules
  instance.register(createDeletionRoutes, { prefix: '/api/v1' });
  instance.register(createFlacUpgradeRoutes, { prefix: '/api/v1' });
  instance.register(createAlbumSplitRoutes, { prefix: '/api/v1' });
  instance.register(createAlbumMoveRoutes, { prefix: '/api/v1' });
  instance.register(createNamingRoutes, { prefix: '/api/v1' });
  // Quiet Listener Home shelves (Track 4 Bet #1B)
  instance.register(createHomeRoutes, { prefix: '/api/v1' });
  // Living Liner: credits graph, label catalogues, PDF booklets & sleeve scans (Track 4 Bet #2A)
  instance.register(createCreditsRoutes, { prefix: '/api/v1' });
  instance.register(createLabelsRoutes, { prefix: '/api/v1' });
  instance.register(createSidecarRoutes, { prefix: '/api/v1' });
  // Audiophile Integrity & Mastering Lab (Track 4 Bet #3A)
  instance.register(createIntegrityRoutes, { prefix: '/api/v1' });
  // Record Store Mode pocket index (Track 4 PR 4B)
  instance.register(createPocketIndexRoutes, { prefix: '/api/v1' });
}
