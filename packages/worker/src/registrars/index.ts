import { coreWorkerRegistrations } from './core.js';
import { extensionWorkerRegistrations } from './extensions.js';
import { musicWorkerRegistrations } from './music.js';
import type { QueueRegistration, RegistrarDeps } from './types.js';

export { applyQueueRegistrations, type QueueRegistration, type RegistrarDeps } from './types.js';

/** All declarative queue registrations across Core, Music, and Extensions. */
export function allWorkerRegistrations(deps: RegistrarDeps): QueueRegistration[] {
  return [
    ...coreWorkerRegistrations(deps),
    ...musicWorkerRegistrations(deps),
    ...extensionWorkerRegistrations(deps),
  ];
}
