import JellyfinAPI from '@server/api/jellyfin';
import PlexAPI from '@server/api/plexapi';
import { MediaServerType } from '@server/constants/server';
import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import type { AdditionalMediaServer, Library } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import { getHostname } from '@server/utils/getHostname';

// Big Jellyfin libraries are listed in a single, slow request
const BACKGROUND_TIMEOUT = 2 * 60 * 1000;

type MediaServerConnection = Pick<
  AdditionalMediaServer,
  'type' | 'ip' | 'port' | 'useSsl' | 'urlBase' | 'token'
>;

export const isPlexType = (type: MediaServerType): boolean =>
  type === MediaServerType.PLEX;

export const isJellyfinType = (type: MediaServerType): boolean =>
  type === MediaServerType.JELLYFIN || type === MediaServerType.EMBY;

export const hasMediaServer = (
  matches: (type: MediaServerType) => boolean
): boolean => {
  const settings = getSettings();

  return (
    matches(settings.main.mediaServerType) ||
    settings.mediaServers.some((server) => matches(server.type))
  );
};

export const getAdminPlexToken = async (): Promise<string | undefined> => {
  const admin = await getRepository(User).findOne({
    select: { id: true, plexToken: true },
    where: { id: 1 },
  });

  return admin?.plexToken ?? undefined;
};

export const createPlexClient = (
  server: MediaServerConnection,
  adminPlexToken?: string,
  timeout = BACKGROUND_TIMEOUT
): PlexAPI =>
  new PlexAPI({
    plexToken: server.token || adminPlexToken,
    plexSettings: server,
    timeout,
  });

export const createJellyfinClient = (
  server: MediaServerConnection & { userId?: string },
  timeout = BACKGROUND_TIMEOUT
): JellyfinAPI => {
  const client = new JellyfinAPI(
    getHostname(server),
    server.token,
    undefined,
    server.type,
    timeout
  );

  client.setUserId(server.userId ?? '');

  return client;
};

export type FoundLibrary = {
  key: string;
  title: string;
  type: Library['type'];
};

export const mergeLibraries = (
  found: FoundLibrary[],
  existing: Library[]
): Library[] =>
  found.map((library) => {
    const known = existing.find((l) => l.id === library.key);

    return {
      id: library.key,
      name: library.title,
      enabled: known?.enabled ?? false,
      type: library.type,
      lastScan: known?.lastScan,
    };
  });

export const probeMediaServer = async (
  server: MediaServerConnection
): Promise<Pick<AdditionalMediaServer, 'serverId' | 'name' | 'userId'>> => {
  const timeout = getSettings().network.apiRequestTimeout;

  if (isPlexType(server.type)) {
    const status = await createPlexClient(
      server,
      await getAdminPlexToken(),
      timeout
    ).getStatus();

    if (!status?.MediaContainer?.machineIdentifier) {
      throw new Error('Server not found');
    }

    return {
      serverId: status.MediaContainer.machineIdentifier,
      name: status.MediaContainer.friendlyName,
    };
  }

  const client = createJellyfinClient(server, timeout);
  const info = await client.getSystemInfo();

  if (!info?.Id) {
    throw new Error('Server not found');
  }

  const { users } = await client.getUsers();

  return {
    serverId: info.Id,
    name: info.ServerName,
    userId: users.find((user) => user.Policy?.IsAdministrator)?.Id,
  };
};

export const fetchMediaServerLibraries = async (
  server: AdditionalMediaServer
): Promise<FoundLibrary[]> => {
  const timeout = getSettings().network.apiRequestTimeout;

  return isPlexType(server.type)
    ? createPlexClient(
        server,
        await getAdminPlexToken(),
        timeout
      ).getMediaLibraries()
    : createJellyfinClient(server, timeout).getLibraries({ strict: true });
};
