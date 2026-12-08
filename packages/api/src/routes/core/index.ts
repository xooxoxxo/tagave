import type { FastifyInstance } from 'fastify';
import { applyBackupSchedule, type BackupService } from '../../lib/backupService.js';
import { getBoss } from '../../boss.js';
import { createAuthRoutes } from './auth.js';
import { createBackupRoutes } from './backups.js';
import { createBetterAuthRoutes } from './betterAuth.js';
import { createFacetRoutes } from './facets.js';
import { createHealthRoutes } from './health.js';
import { createImageRoutes } from './images.js';
import { createInviteRoutes } from './invites.js';
import { createJobRoutes } from './jobs.js';
import { createMaintenanceRoutes } from './maintenance.js';
import { createModuleRoutes } from './modules.js';
import { createTunnelRoutes } from './tunnel.js';
import { createOidcSettingsRoutes } from './oidc.js';
import { createSearchRoutes } from './search.js';
import { createStorageRoutes } from './storage.js';
import { createSystemRoutes } from './system.js';
import { createTerminalRoutes } from './terminals.js';
import { createUpdateRoutes } from './updates.js';
import { createUpdaterInternalRoutes, createUpdaterRoutes } from './updater.js';
import { createUserPrefsRoutes } from './userPrefs.js';
import { createUserRoutes } from './users.js';
import { createTunnelProofRoutes } from './tunnelProof.js';

export interface CoreRouteDeps {
  backupService: BackupService;
  cacheDir?: string | undefined;
}

/** Public and updater-signed core routes mounted on the root Fastify instance. */
export function registerCorePublicRoutes(app: FastifyInstance): void {
  // Health check endpoint (no auth required)
  app.register(createHealthRoutes, { prefix: '/api/v1' });

  // Signed by the updater instead of a session (opt-in updater)
  app.register(createUpdaterInternalRoutes, { prefix: '/api/v1' });

  // Better Auth: /api/auth/* (sign-in, sign-out, session, 2FA, passkeys)
  app.register(createBetterAuthRoutes);

  // Auth routes (no auth required for setup/login)
  app.register(createAuthRoutes, { prefix: '/api/v1/auth' });

  // Invite and set-password links: opened before the person has an account
  app.register(createInviteRoutes, { prefix: '/api/v1' });

  // Proof that a tunnel address reaches this install: the updater's probe has no session
  app.register(createTunnelProofRoutes, { prefix: '/api/v1' });
}

/** Session-authenticated core platform routes. */
export function registerCoreRoutes(instance: FastifyInstance, deps: CoreRouteDeps): void {
  // System checks with a fix per failure (status page, first-run wizard)
  instance.register(createSystemRoutes, { prefix: '/api/v1' });
  // Build identity + release feed (PLT-5 / XO-313)
  instance.register(createUpdateRoutes, { prefix: '/api/v1' });
  // The opt-in updater: start an update, follow its run (owner, step-up)
  instance.register(createUpdaterRoutes, { prefix: '/api/v1' });
  // Settings › Modules: optional parts from the signed catalogue (owner, step-up)
  instance.register(createModuleRoutes, { prefix: '/api/v1' });
  // Settings › Remote access: the Cloudflare Tunnel, through the updater (owner, step-up re-proved)
  instance.register(createTunnelRoutes, { prefix: '/api/v1' });
  // Job & maintenance routes
  instance.register(createJobRoutes, { prefix: '/api/v1' });
  instance.register(createMaintenanceRoutes, { prefix: '/api/v1' });
  // Image serving & search
  instance.register(createImageRoutes, { prefix: '/api/v1' });
  instance.register(createSearchRoutes, { prefix: '/api/v1' });
  // Database backups (Settings › Backups)
  instance.register(createBackupRoutes, {
    prefix: '/api/v1',
    service: deps.backupService,
    onSettingsChanged: async () => applyBackupSchedule(await getBoss(), deps.backupService),
  });
  // Settings › Storage: disk use and the tag-change cleanup (owner only)
  instance.register(createStorageRoutes, { prefix: '/api/v1', backupDir: deps.backupService.dir, cacheDir: deps.cacheDir });
  // Settings › Users: people, roles, invites & OIDC (owner)
  instance.register(createUserRoutes, { prefix: '/api/v1' });
  instance.register(createOidcSettingsRoutes, { prefix: '/api/v1' });
  // Facets (what is on, for the app to hide what is off) and the Music Connections module row
  instance.register(createFacetRoutes, { prefix: '/api/v1' });
  // Each person's own preferences that follow them between devices (the colour theme)
  instance.register(createUserPrefsRoutes, { prefix: '/api/v1' });
  // Each person's terminals (the tagave CLI): list them, sign one out
  instance.register(createTerminalRoutes, { prefix: '/api/v1' });
}
