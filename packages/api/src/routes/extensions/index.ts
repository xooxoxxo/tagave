import type { FastifyInstance } from 'fastify';
import { createAutotaggerRoutes } from './autotagger.js';
import { createConnectRoutes, createManifestRoute } from './connect.js';
import { createDjRoutes } from './dj.js';
import { createLidarrRoutes } from './lidarr.js';
import { createLikeRoutes } from './likes.js';
import { createListenLinksRoutes } from './listenLinks.js';
import { createListeningLedgerRoutes } from './listeningLedger.js';
import { createMcConnectionRoutes } from './mcConnections.js';
import { createMcFeedRoutes } from './mcFeeds.js';
import { createMcWantlistRoutes } from './mcWantlist.js';
import { createPlayerRoutes } from './player.js';
import { createPlayerDeviceRoutes } from './playerDevices.js';
import { createPlayerListeningRoutes } from './playerListening.js';
import { createPlayerQueueRoutes } from './playerQueue.js';
import { createPlaylistRoutes } from './playlists.js';
import { createSubsonicGatewayRoutes } from './subsonicGateway.js';

/** Public / bearer-gated Music Connections routes mounted on the root instance. */
export function registerExtensionPublicRoutes(app: FastifyInstance): void {
  // Music Connections: manifest (outside /api, public), OAuth provider, and bearer-gated feeds (/mc/v1)
  app.register(createManifestRoute);
  app.register(createConnectRoutes, { prefix: '/api/v1' });
  app.register(createMcFeedRoutes);
  // Phone apps reach the bundled player through tagave (/rest/*): the gateway checks the phone password itself
  app.register(createSubsonicGatewayRoutes);
}

/** Session-authenticated optional extension routes. */
export function registerExtensionRoutes(instance: FastifyInstance): void {
  // Player: capabilities, server config, queue, stream proxy, play events, scrobbling, devices
  instance.register(createPlayerRoutes, { prefix: '/api/v1' });
  instance.register(createPlayerListeningRoutes, { prefix: '/api/v1' });
  instance.register(createListeningLedgerRoutes, { prefix: '/api/v1' });
  instance.register(createPlayerQueueRoutes, { prefix: '/api/v1' });
  instance.register(createPlayerDeviceRoutes, { prefix: '/api/v1' });
  // Music Connections: links and wantlist suggestions
  instance.register(createMcConnectionRoutes, { prefix: '/api/v1' });
  instance.register(createMcWantlistRoutes, { prefix: '/api/v1' });
  // Listen elsewhere, DJ, Playlists, Autotagger, Likes, Lidarr
  instance.register(createListenLinksRoutes, { prefix: '/api/v1' });
  instance.register(createDjRoutes, { prefix: '/api/v1' });
  instance.register(createPlaylistRoutes, { prefix: '/api/v1' });
  instance.register(createAutotaggerRoutes, { prefix: '/api/v1' });
  instance.register(createLikeRoutes, { prefix: '/api/v1' });
  instance.register(createLidarrRoutes, { prefix: '/api/v1' });
}
