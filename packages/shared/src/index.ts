/**
 * @tagave/shared - Shared Zod schemas and TypeScript types
 *
 * Exports organized by domain:
 * - Schemas with .Schema suffix for validation
 * - Types inferred from schemas
 * - Utility functions and enums
 *
 * Usage:
 *   import { sessionUserSchema, type SessionUser } from '@tagave/shared';
 *   const validated = sessionUserSchema.parse(data);
 */

// Auth domain
export {
  userRoleSchema,
  type UserRole,
  setupRequestSchema,
  type SetupRequest,
  loginRequestSchema,
  type LoginRequest,
  sessionUserSchema,
  type SessionUser,
  type TerminalSessionView,
} from './auth.js';

// Roles and permissions
export {
  ROLES,
  roleSchema,
  type Role,
  PERMISSIONS,
  permissionSchema,
  type Permission,
  ROLE_PERMISSIONS,
  can,
  type RoutePermission,
  ROLE_LABELS,
  ROLE_DESCRIPTIONS,
} from './permissions.js';

// People: Settings › Users and invite links
export * from './users.js';
export * from './oidc.js';

// Library and scanning
export {
  scanRootSchema,
  type ScanRoot,
  type StartScanResponse,
  type AlbumRescanResponse,
  SCAN_ROOT_EMPTY_MESSAGE,
  SCAN_OFFLINE_SKIP,
  createScanRootSchema,
  type CreateScanRootRequest,
  patchScanRootSchema,
  type PatchScanRootRequest,
  librarySchema,
  type Library,
  scanStatsSchema,
  type ScanStats,
  genreMapSchema,
  type GenreMap,
  librarySettingsViewSchema,
  type LibrarySettingsView,
  patchLibrarySettingsSchema,
  type PatchLibrarySettings,
} from './library.js';

// Music folder reach: what the folder watch last saw on each root (0097)
export { REACH_VALUES, type Reach, REACH_REASONS, type ReachReason, type WaitingCounts, type MusicFolderView, type MusicFolderNoticeKind, type MusicFolderResponse } from './musicFolder.js';

// Album data
export {
  albumStateSchema,
  type AlbumState,
  formatBreakdownSchema,
  type FormatBreakdown,
  qualityFlagSchema,
  type QualityFlag,
  albumSummarySchema,
  type AlbumSummary,
  matchInfoSchema,
  type MatchInfo,
  decidedKindSchema,
  type DecidedKind,
  localTrackSchema,
  type LocalTrack,
  localFileSchema,
  type LocalFile,
  canonicalTrackSchema,
  type CanonicalTrack,
  externalLinkSchema,
  type ExternalLink,
  albumDetailSchema,
  type AlbumDetail,
  metadataDiffSchema,
  type MetadataDiff,
} from './album.js';

// Build identity and updates (PLT-5 / XO-313)
export {
  buildInfoSchema,
  type BuildInfoView,
  workerVersionSchema,
  type WorkerVersion,
  releaseNoteSchema,
  type ReleaseNote,
  updatesFeedSchema,
  updatesStatusSchema,
  type UpdatesStatus,
  setUpdatesFeedSchema,
  type SetUpdatesFeed,
  skipUpdateSchema,
  type SkipUpdate,
  installMethodSchema,
  type InstallMethod,
  installInfoSchema,
  type InstallInfo,
  DEFAULT_RELEASES_URL,
  UPDATE_CHECK_INTERVAL_MS,
  GITHUB_RELEASES_URL_RE,
  isGithubReleasesUrl,
  compareVersions,
} from './updates.js';

// Database backups (Settings › Backups)
export {
  backupKindSchema,
  type BackupKindView,
  backupEntrySchema,
  type BackupEntryView,
  backupSettingsSchema,
  type BackupSettingsView,
  backupFrequency,
  backupSchedule,
  backupFrequencySchema,
  NIGHTLY_BACKUP_HOUR,
  type BackupFrequency,
  backupRunSchema,
  type BackupRunView,
  backupKindSummarySchema,
  type BackupKindSummaryView,
  backupsStatusSchema,
  type BackupsStatus,
} from './backups.js';

// Album grid query, facets, saved views (BRW-1 + Focus 2.0)
export {
  MULTI_FILTER_KEYS,
  INCLUDE_MULTI_FILTER_KEYS,
  EXCLUDE_MULTI_FILTER_KEYS,
  EXCLUDE_KEY_FOR,
  INCLUDE_KEY_FOR,
  isExcludeFilterKey,
  type MultiFilterKey,
  type IncludeMultiFilterKey,
  type ExcludeMultiFilterKey,
} from './viewKeys.js';
export {
  albumsQuerySchema,
  type AlbumsQuery,
  validateAlbumsYearRange,
  albumStateFilterSchema,
  albumGapFilterSchema,
  albumResolutionSchema,
  type AlbumResolution,
  albumReleaseTypeSchema,
  type AlbumReleaseType,
  albumPlayedFilterSchema,
  type AlbumPlayedFilter,
  albumVersionsFilterSchema,
  type AlbumVersionsFilter,
  bulkAlbumActionSchema,
  type BulkAlbumAction,
  bulkAlbumsRequestSchema,
  type BulkAlbumsRequest,
  bulkAlbumsResultSchema,
  type BulkAlbumsResult,
  BULK_JOB_CAP,
  BULK_UPDATE_CAP,
  facetCountSchema,
  yearBoundsSchema,
  albumFilterCountsSchema,
  type AlbumFilterCounts,
  savedViewSchema,
  type SavedView,
  createSavedViewSchema,
  type CreateSavedView,
  patchSavedViewSchema,
  type PatchSavedView,
  queryQueueModeSchema,
  type QueryQueueMode,
  albumsQueueRequestSchema,
  type AlbumsQueueRequest,
  savedViewQueueRequestSchema,
  type SavedViewQueueRequest,
  type QueryQueueResponse,
  type NspPreviewResponse,
} from './views.js';

// Reviews and listens (REV-1..3)
export {
  listenFormatSchema,
  type ListenFormat,
  ownRatingSchema,
  putOwnReviewSchema,
  type PutOwnReview,
  ownReviewSchema,
  type OwnReview,
  reviewRevisionSchema,
  type ReviewRevision,
  createListenSchema,
  type CreateListen,
  listenSchema,
  type Listen,
  createClippingSchema,
  type CreateClipping,
  clippingSchema,
  type Clipping,
  externalReviewSourceSchema,
  type ExternalReviewSource,
  externalReviewSchema,
  type ExternalReview,
  REVIEW_LINK_SOURCES,
  reviewLinkLabel,
  reviewLinkSchema,
  type ReviewLink,
  reviewsBundleSchema,
  criticScoreSchema,
  type CriticScore,
  type ReviewsBundle,
  httpOnly,
} from './review.js';

// Jobs and SSE events
export {
  jobTypeSchema,
  type JobType,
  jobStateSchema,
  type JobState,
  jobSubjectTypeSchema,
  type JobSubjectType,
  jobProgressSchema,
  type JobProgress,
  jobRunSchema,
  type JobRun,
  providerStateSchema,
  type ProviderState,
  jobProgressEventSchema,
  type JobProgressEvent,
  jobCompletedEventSchema,
  type JobCompletedEvent,
  jobFailedEventSchema,
  type JobFailedEvent,
  scanStatsEventSchema,
  type ScanStatsEvent,
  queueChangedEventSchema,
  type QueueChangedEvent,
  providerStateEventSchema,
  type ProviderStateEvent,
  sseEventSchema,
  type SseEvent,
  type JobViewStatus,
  type JobView,
  type JobsSummary,
  type JobsListResponse,
} from './job.js';

// Pagination
export {
  paginationEnvelopeSchema,
  paginationParamsSchema,
  type PaginationParams,
  type PaginationEnvelope,
} from './pagination.js';

// Problem details and errors
export {
  problemDetailsSchema,
  type ProblemDetails,
  HttpStatusCode,
  createProblemDetails,
  PROBLEM_TYPES,
} from './problem.js';

// Canonical fields and tag mapping
export {
  CanonicalField,
  type CanonicalField as CanonicalFieldType,
  canonicalFieldSchema,
  type TagSet,
  tagSetSchema,
  REPLAYGAIN_FIELDS,
  type ReplayGainField,
  isReplayGainField,
} from './tags.js';

// Tag plans and policies (M2)
export {
  tagPlanScopeSchema,
  type TagPlanScope,
  tagPolicyPresetSchema,
  type TagPolicyPreset,
  tagFieldPolicySchema,
  type TagFieldPolicy,
  tagPoliciesSchema,
  type TagPolicies,
  tagDiffEntrySchema,
  type TagDiffEntry,
  tagPlanSkippedFileSchema,
  type TagPlanSkippedFile,
  tagPlanStatsSchema,
  type TagPlanStats,
  tagPlanSchema,
  type TagPlan,
  tagPlanPreviewJobSchema,
  type TagPlanPreviewJob,
  createTagPlanSchema,
  type CreateTagPlan,
  TAG_PLAN_NAME_MAX,
  renameTagPlanSchema,
  type RenameTagPlan,
  tagPlanResultAlbumSchema,
  type TagPlanResultAlbum,
  tagPlanResultsSchema,
  type TagPlanResults,
  tagPlanItemSchema,
  type TagPlanItem,
  MANUAL_TAG_FIELDS,
  type ManualTagField,
  manualTagValuesSchema,
  type ManualTagValues,
  FINISHED_PLAN_STATUSES,
  isFinishedPlanStatus,
  matchConfidence,
  LOW_MATCH_CONFIDENCE,
} from './tagPlan.js';

// Settings › Storage: disk use and tag-change cleanup
export {
  STORAGE_CATEGORIES,
  storageCategoryOf,
  tagChangeCleanupRequestSchema,
  type StorageCategoryKey,
  type StorageOverview,
  type StorageCategoryView,
  type StorageFolderView,
  type StorageStep,
  type StorageProblem,
  type DiskPathKey,
  type DiskPathView,
  type DiskFilesystemView,
  type DiskUnmeasuredView,
  type DiskSpaceView,
  type TagChangeCleanupScope,
  type TagChangeCleanupRequest,
  type TagChangeCleanupPreview,
  type TagChangeCleanupResult,
} from './storage.js';

// Artist names as the library shows them (numbered album artists, VA spellings)
export {
  VARIOUS_ARTISTS,
  isVariousArtists,
  stripTrackNumberPrefix,
  leadingNumberOf,
  displayArtistName,
} from './artistNames.js';

// Artist names in the artists list: safe display, grouping and A–Z order
export {
  UNKNOWN_ARTIST,
  ARTIST_GROUP_ORDER,
  type ArtistGroupKey,
  type ArtistSortable,
  type ArtistNameKey,
  cleanArtistName,
  artistLabel,
  isSymbolOnlyName,
  artistGroup,
  artistGroupLabel,
  artistSortText,
  artistNameKey,
  compareArtistNameKeys,
  compareArtistNames,
  artistInitials,
} from './artistLabels.js';

// Gap decisions and the Tasks list (0032)
export {
  TASK_DONE_DAYS,
  TASK_NOTE_MAX,
  type GapState,
  type GapDismissReason,
  type GapTask,
  type GapTasksResponse,
  type GapTaskCounts,
} from './gaps.js';

// Owner-requested identification: live job state + recorded outcome
export type {
  IdentifyRequestKind,
  IdentifyOutcomeKind,
  ReleaseChoice,
  IdentifyOutcomeView,
  IdentifyRequestView,
} from './identify.js';
export { IDENTIFY_REQUESTED_BY_OWNER } from './identify.js';

// Open-folder links (album page, Settings › Scan roots)
export { FOLDER_LINK_SCHEMES, folderLinkBaseProblem, normalizeFolderLinkBase, folderLinkFor } from './folderLink.js';

// Review matches: match percent, edition comparison, auto-accept rules
export {
  matchPercent,
  matchStrength,
  compareEdition,
  everyCheckAgrees,
  statusTag,
  yearOf,
  autoAcceptRulesSchema,
  autoAcceptSourceSchema,
  DEFAULT_AUTO_ACCEPT_RULES,
  AUTO_ACCEPT_REASON_PREFIX,
} from './matchReview.js';
export type {
  MatchStrength,
  Verdict,
  ComparisonField,
  ComparisonRow,
  ComparableAlbum,
  ComparableEdition,
  AutoAcceptSource,
  AutoAcceptRules,
  AutoAcceptRecentItem,
  AutoAcceptView,
  AutoAcceptPreview,
} from './matchReview.js';

// The opt-in in-app updater (Settings › Updates) and step-up
export {
  UPDATE_STEPS,
  UPDATE_TARGET_RE,
  STEP_UP_WINDOW_MS,
  SELF_REPLACE_STALE_MS,
  startUpdateSchema,
  type StartUpdate,
  type UpdateStepId,
  type UpdateStepStatus,
  type UpdateStep,
  type UpdateLogLine,
  type UpdateRunStatus,
  type UpdateRollback,
  type UpdateRun,
  type UpdateProgress,
  type UpdateStall,
  type UpdateStallCause,
  type UpdaterStatus,
  type UpdaterSelfReplace,
  type UpdaterView,
  type MusicBoot,
  type MusicBootCode,
  type StepUpMethod,
  type StepUpStatus,
} from './updater.js';

// Optional modules (Settings › Modules) and the signed release manifest
export {
  MODULE_ENABLE_STEPS,
  MODULE_DISABLE_STEPS,
  MODULE_ID_RE,
  DEFAULT_RELEASE_ASSETS_URL,
  MANIFEST_FILE,
  MANIFEST_SIGNATURE_FILE,
  moduleActionSchema,
  moduleCommand,
  type ModuleAction,
  type ReleaseImage,
  type ReleaseManifest,
  type ModuleSetting,
  type ModuleEntry,
  type ModuleAppData,
  type ModuleStepId,
  type ModuleStep,
  type ModuleRun,
  type ModuleState,
  type ModuleStatus,
  type UpdaterModules,
  type ModulesView,
} from './modules.js';

// The opt-in player module (Navidrome or another Subsonic-compatible server)
export {
  playerManagedSchema,
  type PlayerManaged,
  playerCapabilitySchema,
  type PlayerCapability,
  capabilitiesViewSchema,
  type CapabilitiesView,
  nspSyncSettingsSchema,
  type NspSyncSettings,
  DEFAULT_NSP_SYNC_SETTINGS,
  type PlayerSettingsView,
  PLAYER_SCAN_HELD,
  savePlayerServerSchema,
  type SavePlayerServer,
  unplayableReasonSchema,
  type UnplayableReason,
  type PlayerQueueTrack,
  type PlayerQueueView,
  type PlayerScanStatus,
  type PlayerAlbumAvailability,
  STREAM_FORMATS,
  streamFormatSchema,
  type StreamFormat,
  STREAM_BITRATES,
  streamQuerySchema,
  type StreamQuery,
  castUrlRequestSchema,
  type CastUrlRequest,
  type CastReach,
  type CastUrlView,
  playerQualitySchema,
  type PlayerQuality,
  PLAYER_QUALITY_STORAGE_KEY,
  playEventKindSchema,
  type PlayEventKind,
  playEventSchema,
  type PlayEvent,
} from './player.js';

// The player per person: accounts on the player server, listens, scrobbling
export {
  scrobbleServiceSchema,
  type ScrobbleService,
  type ScrobblingSettingsView,
  saveLastfmAppSchema,
  type SaveLastfmApp,
  type ScrobbleAccountView,
  type PlayerAccountView,
  type ListeningView,
  type PlayHistoryItem,
  type ListenHistoryItem,
  type ListeningHistoryView,
  connectListenbrainzSchema,
  phonePasswordSchema,
  ownPlayerAccountSchema,
  type OwnPlayerAccount,
  type LastfmStartView,
  type ConnectListenbrainzView,
} from './listening.js';

// Settings › Modules › Music Connections: Music Connections links made from this tagave
export {
  type McLinkState,
  type McCapabilityView,
  type McLinkView,
  type McConnectionsView,
  mcRemoteUrlSchema,
  type McRemoteUrl,
  type McStartView,
  type McLinkErrorCode,
} from './connections.js';

// Facets and modules (GET /api/v1/facets), the Music Connections module row, wantlist suggestions
export {
  type FacetStateView,
  type ModuleStateView,
  type FacetsView,
  type McModuleView,
  mcModuleSchema,
  mcRemoveDataSchema,
  type WantlistSuggestionView,
  type WantlistEntryView,
  type WantlistView,
  wantlistDecisionSchema,
  type WantlistDecision,
} from './facets.js';

// Listen elsewhere (the listen-links module): links to streaming platforms
export {
  LISTEN_PLATFORMS,
  LISTEN_PLATFORM_NAMES,
  listenPlatformSchema,
  type ListenPlatform,
  type ListenLinkKind,
  type ListenLinkSource,
  listenSearchUrl,
  type ListenLinkView,
  type AlbumListenLinksView,
  type ArtistListenLinksView,
  type ListenPrefsView,
  listenPrefsSchema,
  splitPrimary,
  type ListenLinksModuleView,
  listenLinksModuleSchema,
} from './listenLinks.js';

// Similar artists (the similar-artists module)
export * from './similarArtists.js';

// DJ (the dj module): what the player's DJ engine reads, the module's page
export * from './dj.js';

// The play queue per person (player module) and playlists (their own module)
export * from './playQueue.js';
export * from './playerDevices.js';
export * from './playlists.js';

// Likes: hearts on songs, albums and artists
export * from './likes.js';

// Each person's own preferences that follow them between devices (the colour theme)
export * from './userPrefs.js';

// The books app (the spike, behind TAGAVE_DEV_APPS): the Books page and its Settings › Modules row
export * from './books.js';
// Accept batches (Library care › Review › batches)
export * from './batches.js';
// Who decided a match, in one line (the album page)
export * from './provenance.js';

// The autotagger module: its per-library settings and price rows
export * from './autotagger.js';
// Deleting songs and albums: Mark or Trash, Library care › Deleting
export * from './deletions.js';
export * from './albumSplits.js';
export * from './maintenance.js';
export * from './albumMoves.js';

// Get missing albums through Lidarr (the lidarr module)
export * from './lidarr.js';

// Naming rules, Library care › Organize, the drop pool and its Inbox (0081)
export * from './naming.js';

// Quiet Listener Home (GET /api/v1/libraries/:libraryId/home)
export * from './home.js';

// Living Liner (Track 4 Bet #2: credits, labels, sidecars & versions)
export * from './credits.js';
export * from './labels.js';
export * from './sidecars.js';

// Audiophile Integrity & Mastering Lab (Track 4 Bet #3)
export * from './audioIntegrity.js';

// Quiet Personal Listening Ledger (Track 4 Bet #5)
export * from './listeningLedger.js';

// Record Store Mode (Track 4 Bet #4): physical copies, collector fields, barcode lookup
export * from './collection.js';

// Pocket index (Track 4 PR 4B): offline library buckets for the phone
export * from './pocketIndex.js';
export * from './tunnel.js';
