import { MediaServerType } from '@server/constants/server';
import { startJobs } from '@server/job/schedule';
import type { FoundLibrary } from '@server/lib/mediaServers';
import {
  fetchMediaServerLibraries,
  isJellyfinType,
  isPlexType,
  mergeLibraries,
  probeMediaServer,
} from '@server/lib/mediaServers';
import { jellyfinFullScanner } from '@server/lib/scanners/jellyfin';
import { plexFullScanner } from '@server/lib/scanners/plex';
import type { AdditionalMediaServer } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { randomUUID } from 'crypto';
import { Router } from 'express';
import { z } from 'zod';

const mediaServerRoutes = Router();

const mediaServerSchema = z
  .object({
    type: z.union([
      z.literal(MediaServerType.PLEX),
      z.literal(MediaServerType.JELLYFIN),
      z.literal(MediaServerType.EMBY),
    ]),
    ip: z.string().trim().min(1),
    port: z.number().int().min(1).max(65535),
    useSsl: z.boolean().default(false),
    urlBase: z.string().trim().default(''),
    externalUrl: z.string().trim().default(''),
    token: z.string().trim().default(''),
  })
  .refine(({ type, token }) => isPlexType(type) || token.length > 0);

const libraryUpdateSchema = z.object({
  enabled: z.boolean(),
});

const invalidBody = { status: 400, message: 'Invalid request body.' };
const notFound = { status: 404, message: 'Media server not found.' };
const alreadyConfigured = {
  status: 409,
  message: 'This media server is already configured.',
};

const findServer = (id: string): AdditionalMediaServer | undefined =>
  getSettings().mediaServers.find((server) => server.id === id);

const isAlreadyConfigured = (serverId: string, ignoredId?: string): boolean => {
  const { main, plex, jellyfin, mediaServers } = getSettings();

  return (
    (isPlexType(main.mediaServerType) && plex.machineId === serverId) ||
    (isJellyfinType(main.mediaServerType) && jellyfin.serverId === serverId) ||
    mediaServers.some(
      (server) => server.serverId === serverId && server.id !== ignoredId
    )
  );
};

/** Returns false when a full scan of this kind of server is already running */
const startScan = (server: AdditionalMediaServer): boolean => {
  const scanner = isPlexType(server.type)
    ? plexFullScanner
    : jellyfinFullScanner;

  if (scanner.status().running) {
    return false;
  }

  scanner.run(server.id);

  return true;
};

const connectionError = (e: Error & { errorCode?: string }) => {
  logger.error('Something went wrong connecting to media server', {
    label: 'API',
    errorMessage: e.message || e.errorCode,
  });

  return { status: 502, message: 'Unable to connect to media server.' };
};

mediaServerRoutes.get('/', (_req, res) => {
  return res.status(200).json(getSettings().mediaServers);
});

mediaServerRoutes.post('/', async (req, res, next) => {
  const body = mediaServerSchema.safeParse(req.body);

  if (!body.success) {
    return next(invalidBody);
  }

  let server: AdditionalMediaServer;

  try {
    server = {
      ...body.data,
      ...(await probeMediaServer(body.data)),
      id: randomUUID(),
      libraries: [],
    };
    server.libraries = mergeLibraries(
      await fetchMediaServerLibraries(server),
      []
    );
  } catch (e) {
    return next(connectionError(e));
  }

  if (isAlreadyConfigured(server.serverId)) {
    return next(alreadyConfigured);
  }

  const settings = getSettings();
  settings.mediaServers = [...settings.mediaServers, server];
  await settings.save();
  startJobs();

  return res.status(201).json(server);
});

mediaServerRoutes.put<{ id: string }>('/:id', async (req, res, next) => {
  const body = mediaServerSchema.safeParse(req.body);

  if (!body.success) {
    return next(invalidBody);
  }

  if (!findServer(req.params.id)) {
    return next(notFound);
  }

  let updated: AdditionalMediaServer;
  let libraries: FoundLibrary[];

  try {
    updated = {
      ...body.data,
      ...(await probeMediaServer(body.data)),
      id: req.params.id,
      libraries: [],
    };
    libraries = await fetchMediaServerLibraries(updated);
  } catch (e) {
    return next(connectionError(e));
  }

  // It may have changed while waiting for the server
  const current = findServer(req.params.id);

  if (!current) {
    return next(notFound);
  }

  const isSameServer = updated.serverId === current.serverId;

  // Stored item IDs are not valid on a different server
  if (!isSameServer) {
    updated.id = randomUUID();
  }

  updated.libraries = mergeLibraries(
    libraries,
    isSameServer ? current.libraries : []
  );

  if (isAlreadyConfigured(updated.serverId, current.id)) {
    return next(alreadyConfigured);
  }

  const settings = getSettings();
  settings.mediaServers = settings.mediaServers.map((server) =>
    server.id === current.id ? updated : server
  );
  await settings.save();
  startJobs();

  return res.status(200).json(updated);
});

mediaServerRoutes.delete<{ id: string }>('/:id', async (req, res, next) => {
  const server = findServer(req.params.id);

  if (!server) {
    return next(notFound);
  }

  const settings = getSettings();
  settings.mediaServers = settings.mediaServers.filter(
    ({ id }) => id !== server.id
  );
  await settings.save();
  startJobs();

  return res.status(200).json(server);
});

mediaServerRoutes.post<{ id: string }>(
  '/:id/library/sync',
  async (req, res, next) => {
    const requested = findServer(req.params.id);

    if (!requested) {
      return next(notFound);
    }

    let libraries: FoundLibrary[];

    try {
      libraries = await fetchMediaServerLibraries(requested);
    } catch (e) {
      return next(connectionError(e));
    }

    // It may have changed while waiting for the server
    const server = findServer(req.params.id);

    if (!server) {
      return next(notFound);
    }

    server.libraries = mergeLibraries(libraries, server.libraries);

    await getSettings().save();

    return res.status(200).json(server.libraries);
  }
);

mediaServerRoutes.put<{ id: string; libraryId: string }>(
  '/:id/library/:libraryId',
  async (req, res, next) => {
    const body = libraryUpdateSchema.safeParse(req.body);

    if (!body.success) {
      return next(invalidBody);
    }

    const library = findServer(req.params.id)?.libraries.find(
      ({ id }) => id === req.params.libraryId
    );

    if (!library) {
      return next({ status: 404, message: 'Library does not exist.' });
    }

    const wasEnabled = library.enabled;
    library.enabled = body.data.enabled;
    await getSettings().save();

    // Without a full scan, the titles already on the server would only be
    // found by the nightly one
    const server = findServer(req.params.id);

    if (server && library.enabled && !wasEnabled) {
      startScan(server);
    }

    return res.status(200).json(library);
  }
);

mediaServerRoutes.post<{ id: string }>('/:id/scan', (req, res, next) => {
  const server = findServer(req.params.id);

  if (!server) {
    return next(notFound);
  }

  if (!startScan(server)) {
    return next({ status: 409, message: 'A library scan is already running.' });
  }

  return res.status(202).send();
});

export default mediaServerRoutes;
