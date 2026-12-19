import type { JellyfinLibraryItemExtended } from '@server/api/jellyfin';
import type { PlexMetadata } from '@server/api/plexapi';
import { ApiErrorCode } from '@server/constants/error';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import type { MediaServerItem } from '@server/entity/Media';
import Media from '@server/entity/Media';
import mediaLock from '@server/lib/mediaLock';
import {
  createJellyfinClient,
  createPlexClient,
  isPlexType,
} from '@server/lib/mediaServers';
import type { AdditionalMediaServer } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import axios from 'axios';
import { differenceWith, groupBy, isEqual } from 'lodash';

// Whether each version of a file is 4K. Empty when unknown.
type FileVersions = boolean[];

interface ServerItem {
  files: FileVersions[];
  seasons: Map<number, FileVersions[]>;
}

interface Availability {
  exists: boolean;
  seasons: Map<number, boolean>;
}

// Keep the 4K checks in sync with the scanners
const jellyfinVersions = (item: JellyfinLibraryItemExtended): FileVersions =>
  (item.MediaSources ?? []).flatMap((source) =>
    source.MediaStreams.filter((stream) => stream.Type === 'Video').flatMap(
      (stream) => (stream.Width === undefined ? [] : stream.Width > 2000)
    )
  );

const plexVersions = (item: {
  Media?: { videoResolution?: string }[];
}): FileVersions =>
  (item.Media ?? []).flatMap(({ videoResolution }) =>
    videoResolution === undefined ? [] : videoResolution === '4k'
  );

const isConnectionError = (e: Error & { errorCode?: string }): boolean =>
  axios.isAxiosError(e)
    ? !e.response
    : e.errorCode === ApiErrorCode.ConnectionError;

// Keeps items that a scan stored since the media was loaded
export const saveMediaKeepingItems = async (
  media: Media,
  removed: MediaServerItem[] = []
): Promise<void> => {
  const mediaRepository = getRepository(Media);
  const known = media.mediaServerItems;
  const withoutRemoved = (items?: MediaServerItem[] | null) => {
    const remaining = differenceWith(items ?? [], removed, isEqual);
    return remaining.length ? remaining : null;
  };

  await mediaLock.dispatch(media.tmdbId, async () => {
    const stored = await mediaRepository.findOne({ where: { id: media.id } });

    try {
      media.mediaServerItems = withoutRemoved(stored?.mediaServerItems);
      await mediaRepository.save(media);
    } finally {
      media.mediaServerItems = withoutRemoved(known);
    }
  });
};

// Anything that cannot be verified counts as available
class MediaServerAvailability {
  private unreachable = new Set<string>();

  public constructor(
    private readonly adminPlexToken: string | undefined,
    private readonly enable4kMovie: boolean,
    private readonly enable4kShow: boolean
  ) {}

  /** Returns the availability in standard quality and in 4K */
  public async check(media: Media): Promise<[Availability, Availability]> {
    const standard = this.createTier(media, false);
    const uhd = this.createTier(media, true);

    for (const server of getSettings().mediaServers) {
      const itemsById = groupBy(
        media.mediaServerItems?.filter((item) => item.serverId === server.id),
        'itemId'
      );

      for (const [itemId, stored] of Object.entries(itemsById)) {
        const tiers = [standard, uhd].filter((tier) =>
          stored.some((item) => item.is4k === tier.is4k)
        );

        try {
          if (this.unreachable.has(server.id)) {
            throw new Error('Server is unreachable');
          }

          const missingSeasons = tiers.flatMap((tier) =>
            tier.expectedSeasons.filter((season) => !tier.seasons.has(season))
          );
          const item = isPlexType(server.type)
            ? await this.getPlexItem(server, itemId, missingSeasons)
            : await this.getJellyfinItem(server, itemId, missingSeasons);

          if (!item) {
            await saveMediaKeepingItems(media, stored);
            continue;
          }

          for (const tier of tiers) {
            if (media.mediaType === MediaType.MOVIE) {
              tier.exists ||= this.hasTier(
                item.files,
                tier.is4k,
                this.enable4kMovie
              );
              continue;
            }

            for (const season of tier.expectedSeasons) {
              const files = item.seasons.get(season) ?? [];

              if (this.hasTier(files, tier.is4k, this.enable4kShow)) {
                tier.exists = true;
                tier.seasons.set(season, true);
              }
            }
          }
        } catch (e) {
          if (isConnectionError(e)) {
            this.unreachable.add(server.id);
          }

          logger.debug(
            `Failure retrieving [TMDB ID ${media.tmdbId}] from ${server.name}. Assuming it still exists.`,
            { label: 'AvailabilitySync', errorMessage: e.message }
          );

          for (const tier of tiers) {
            tier.exists = true;
            tier.expectedSeasons.forEach((season) =>
              tier.seasons.set(season, true)
            );
          }
        }
      }
    }

    return [standard, uhd];
  }

  private createTier(media: Media, is4k: boolean) {
    return {
      is4k,
      exists: false,
      seasons: new Map<number, boolean>(),
      expectedSeasons: media.seasons
        .filter((season) =>
          [MediaStatus.AVAILABLE, MediaStatus.PARTIALLY_AVAILABLE].includes(
            season[is4k ? 'status4k' : 'status']
          )
        )
        .map((season) => season.seasonNumber),
    };
  }

  private hasTier(
    files: FileVersions[],
    is4k: boolean,
    is4kEnabled: boolean
  ): boolean {
    if (!is4k && !is4kEnabled) {
      return files.length > 0;
    }

    return files.some(
      (versions) => versions.length === 0 || versions.includes(is4k)
    );
  }

  private async getPlexItem(
    server: AdditionalMediaServer,
    itemId: string,
    seasonNumbers: number[]
  ): Promise<ServerItem | undefined> {
    const client = createPlexClient(server, this.adminPlexToken);
    let metadata: PlexMetadata;

    try {
      metadata = await client.getMetadata(itemId);
    } catch (e) {
      if (e.response?.status === 404) {
        return undefined;
      }
      throw e;
    }

    const item: ServerItem = {
      files: [plexVersions(metadata)],
      seasons: new Map(),
    };

    if (seasonNumbers.length > 0) {
      for (const season of (await client.getChildrenMetadata(itemId)) ?? []) {
        if (seasonNumbers.includes(Number(season.index))) {
          const episodes = await client.getChildrenMetadata(season.ratingKey);
          item.seasons.set(
            Number(season.index),
            (episodes ?? []).map(plexVersions)
          );
        }
      }
    }

    return item;
  }

  private async getJellyfinItem(
    server: AdditionalMediaServer,
    itemId: string,
    seasonNumbers: number[]
  ): Promise<ServerItem | undefined> {
    const client = createJellyfinClient(server);
    const metadata = await client.getItemData(itemId, { strict: true });

    if (!metadata) {
      return undefined;
    }

    const item: ServerItem = {
      files: [jellyfinVersions(metadata)],
      seasons: new Map(),
    };

    if (seasonNumbers.length > 0) {
      for (const season of await client.getSeasons(itemId)) {
        if (seasonNumbers.includes(Number(season.IndexNumber))) {
          const episodes = await client.getEpisodes(itemId, season.Id, {
            includeMediaInfo: true,
          });
          item.seasons.set(
            Number(season.IndexNumber),
            episodes.map(jellyfinVersions)
          );
        }
      }
    }

    return item;
  }
}

export default MediaServerAvailability;
