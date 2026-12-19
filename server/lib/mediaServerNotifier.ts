import JellyfinAPI from '@server/api/jellyfin';
import PlexAPI from '@server/api/plexapi';
import RadarrAPI from '@server/api/servarr/radarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import type { MediaServerType } from '@server/constants/server';
import {
  createJellyfinClient,
  createPlexClient,
  getAdminPlexToken,
  isJellyfinType,
  isPlexType,
} from '@server/lib/mediaServers';
import type { Library } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { getHostname } from '@server/utils/getHostname';
import { uniqBy } from 'lodash';

const IMPORT_EVENT = 'downloadFolderImported';
// Tolerates clock drift between Seerr and the *arr servers
const HISTORY_OVERLAP = 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;

interface NotificationTarget {
  id: string;
  name: string;
  type: MediaServerType;
  libraries: Library[];
  client: PlexAPI | JellyfinAPI;
}

class MediaServerNotifier {
  private running = false;
  private readonly startedAt = Date.now();
  private cursors = new Map<string, { lastId: number; polledAt: number }>();
  private pending = new Map<
    string,
    { types: Set<Library['type']>; attempts: number }
  >();

  public async run(): Promise<void> {
    if (this.running) {
      return;
    }

    this.running = true;

    try {
      // Imports are only found once, so get the targets first in case that fails
      const targets = await this.getTargets();
      const importedTypes = await this.findImportedTypes();

      if (importedTypes.size > 0) {
        for (const { id } of targets) {
          this.pending.set(id, {
            types: new Set([
              ...(this.pending.get(id)?.types ?? []),
              ...importedTypes,
            ]),
            attempts: 0,
          });
        }
      }

      await Promise.all(targets.map((target) => this.notify(target)));
    } catch (e) {
      logger.error('Failed to notify media servers about finished downloads', {
        label: 'Media Server Notifier',
        errorMessage: e.message,
      });
    } finally {
      this.running = false;
    }
  }

  private async findImportedTypes(): Promise<Set<Library['type']>> {
    const settings = getSettings();
    // The same instance can be configured twice, e.g. for 4K
    const servers = uniqBy(
      [
        ...settings.radarr.map((server) => {
          const url = RadarrAPI.buildUrl(server, '/api/v3');
          return {
            url,
            name: server.name,
            type: 'movie' as const,
            api: new RadarrAPI({ apiKey: server.apiKey, url }),
          };
        }),
        ...settings.sonarr.map((server) => {
          const url = SonarrAPI.buildUrl(server, '/api/v3');
          return {
            url,
            name: server.name,
            type: 'show' as const,
            api: new SonarrAPI({ apiKey: server.apiKey, url }),
          };
        }),
      ],
      'url'
    );
    const importedTypes = new Set<Library['type']>();

    await Promise.all(
      servers.map(async ({ url, name, type, api }) => {
        const cursor = this.cursors.get(url);
        const polledAt = Date.now();

        try {
          const history = await api.getHistorySince(
            new Date((cursor?.polledAt ?? this.startedAt) - HISTORY_OVERLAP)
          );

          if (
            history.some(
              ({ id, date, eventType }) =>
                eventType === IMPORT_EVENT &&
                (cursor
                  ? id > cursor.lastId
                  : Date.parse(date) >= this.startedAt)
            )
          ) {
            importedTypes.add(type);
          }

          this.cursors.set(url, {
            lastId: history.reduce(
              (lastId, { id }) => Math.max(lastId, id),
              cursor?.lastId ?? 0
            ),
            polledAt,
          });
        } catch (e) {
          logger.warn(`Unable to check finished downloads on ${name}`, {
            label: 'Media Server Notifier',
            errorMessage: e.message,
          });
        }
      })
    );

    return importedTypes;
  }

  private async getTargets(): Promise<NotificationTarget[]> {
    const { main, plex, jellyfin, mediaServers } = getSettings();
    const plexToken = await getAdminPlexToken();
    const targets: NotificationTarget[] = mediaServers.map((server) => ({
      id: server.id,
      name: server.name,
      type: server.type,
      libraries: server.libraries,
      client: isPlexType(server.type)
        ? createPlexClient(server, plexToken)
        : createJellyfinClient(server),
    }));

    if (isPlexType(main.mediaServerType) && plex.ip) {
      targets.push({
        id: 'primary',
        name: plex.name,
        type: main.mediaServerType,
        libraries: plex.libraries,
        client: new PlexAPI({ plexToken }),
      });
    } else if (isJellyfinType(main.mediaServerType) && jellyfin.ip) {
      targets.push({
        id: 'primary',
        name: jellyfin.name,
        type: main.mediaServerType,
        libraries: jellyfin.libraries,
        client: new JellyfinAPI(getHostname(), jellyfin.apiKey),
      });
    }

    return targets;
  }

  private async notify({
    id,
    name,
    type,
    libraries,
    client,
  }: NotificationTarget): Promise<void> {
    const pending = this.pending.get(id);

    if (!pending) {
      return;
    }

    try {
      await Promise.all(
        libraries
          .filter(
            (library) =>
              library.enabled &&
              // Mixed Jellyfin libraries are stored as shows
              (isJellyfinType(type) || pending.types.has(library.type))
          )
          .map((library) => client.refreshLibrary(library.id))
      );
      this.pending.delete(id);
      logger.debug(`Notified ${name} about finished downloads`, {
        label: 'Media Server Notifier',
      });
    } catch (e) {
      pending.attempts += 1;
      const isGivingUp = pending.attempts >= MAX_ATTEMPTS;

      if (isGivingUp) {
        this.pending.delete(id);
      }

      logger.warn(
        `Unable to notify ${name} about finished downloads. ${
          isGivingUp ? 'Giving up.' : 'Will try again on the next run.'
        }`,
        { label: 'Media Server Notifier', errorMessage: e.message }
      );
    }
  }
}

const mediaServerNotifier = new MediaServerNotifier();

export default mediaServerNotifier;
