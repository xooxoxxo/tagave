/**
 * Quiet Listener Home (GET /api/v1/libraries/:libraryId/home):
 * single parallel round-trip feeding the Direction A editorial home canvas
 * (Jump back in, New from followed, Recently added, From the vault).
 */
import type { LidarrRequestState } from './lidarr.js';

export interface HomeJumpBackInItem {
  id: string;
  title: string;
  artistCredit: string | null;
  year: number | null;
  coverUrl: string | null;
  lastPlayedAt: string;
}

export interface HomeNewFromFollowedItem {
  releaseGroupId: string;
  releaseGroupMbid: string | null;
  title: string;
  artistId: string;
  artistName: string;
  firstReleaseDate: string;
  primaryType: string | null;
  localAlbumId: string | null;
  coverUrl: string | null;
  lidarrState: LidarrRequestState | null;
  lidarrProgress: number | null;
  canGetViaLidarr: boolean;
}

export interface HomeRecentlyAddedItem {
  id: string;
  title: string;
  artistCredit: string | null;
  year: number | null;
  coverUrl: string | null;
  createdAt: string;
}

export type HomeVaultReason = 'added_anniversary' | 'released_anniversary' | 'unplayed';

export interface HomeVaultItem {
  id: string;
  title: string;
  artistCredit: string | null;
  year: number | null;
  coverUrl: string | null;
  reason: HomeVaultReason;
  caption: string;
}

export interface HomeView {
  jumpBackIn: HomeJumpBackInItem[];
  newFromFollowed: HomeNewFromFollowedItem[];
  recentlyAdded: HomeRecentlyAddedItem[];
  fromTheVault: HomeVaultItem[];
  canGetViaLidarr: boolean;
  /**
   * This person has any listening history (a heard play, an album listen or a
   * logged record), so Home links the Listening ledger even when no album is
   * left to Jump back in to. Absent from older servers.
   */
  hasListening?: boolean;
}
