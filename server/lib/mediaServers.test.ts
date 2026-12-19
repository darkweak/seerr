import animeList from '@server/api/animelist';
import PlexTvAPI from '@server/api/plextv';
import { MediaStatus, MediaType } from '@server/constants/media';
import { MediaServerType } from '@server/constants/server';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { User } from '@server/entity/User';
import availabilitySync from '@server/lib/availabilitySync';
import MediaServerAvailability from '@server/lib/mediaServerAvailability';
import mediaServerNotifier from '@server/lib/mediaServerNotifier';
import {
  createJellyfinClient,
  createPlexClient,
  getPlexUsersWithAccess,
} from '@server/lib/mediaServers';
import { jellyfinFullScanner } from '@server/lib/scanners/jellyfin';
import { plexFullScanner } from '@server/lib/scanners/plex';
import type {
  AdditionalMediaServer,
  Library,
  RadarrSettings,
  SonarrSettings,
} from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import { setupTestDb } from '@server/test/db';
import type { FakeServer } from '@server/test/fakeServer';
import { startFakeServer } from '@server/test/fakeServer';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

mock.method(animeList, 'sync', async () => undefined);

const TMDB_SHOW = {
  id: 200,
  name: 'Split Show',
  seasons: [1, 2].map((season_number) => ({ season_number, episode_count: 1 })),
  external_ids: { tvdb_id: 300 },
  keywords: { results: [] },
};

for (const { tmdb } of [
  plexFullScanner,
  jellyfinFullScanner,
  availabilitySync,
]) {
  Object.defineProperty(tmdb, 'getTvShowForScan', {
    value: async () => TMDB_SHOW,
    configurable: true,
  });
}

// Do not wait between bundles
Object.defineProperty(jellyfinFullScanner, 'updateRate', { value: 0 });

setupTestDb();

const MOVIES: Library = {
  id: '1',
  name: 'Movies',
  enabled: true,
  type: 'movie',
};
const SHOWS: Library = { id: '2', name: 'Shows', enabled: true, type: 'show' };
const DISABLED: Library = {
  id: '3',
  name: 'Kids',
  enabled: false,
  type: 'movie',
};

const PLEX_FILE = [{ width: 1920, videoResolution: '1080' }];
const JELLYFIN_FILE = [{ MediaStreams: [{ Type: 'Video', Width: 1920 }] }];

const container = (value: object) => ({ MediaContainer: value });

const plexMovie = (ratingKey: string, tmdbId: number) => ({
  ratingKey,
  title: `Movie ${tmdbId}`,
  type: 'movie',
  guid: `tmdb://${tmdbId}`,
  addedAt: 1,
  Media: PLEX_FILE,
});

const plexRoutes = (items: ReturnType<typeof plexMovie>[]) => ({
  '/library/sections': container({ Directory: [] }),
  '/library/sections/1/all': container({
    totalSize: items.length,
    Metadata: items,
  }),
  '/library/sections/2/all': container({ totalSize: 0, Metadata: [] }),
  ...Object.fromEntries(
    items.map((item) => [
      `/library/metadata/${item.ratingKey}`,
      container({ Metadata: [item] }),
    ])
  ),
});

const additionalServer = (
  fake: FakeServer,
  overrides: Partial<AdditionalMediaServer> = {}
): AdditionalMediaServer => ({
  id: 'second',
  type: MediaServerType.PLEX,
  name: 'Second',
  serverId: 'second-machine',
  ip: '127.0.0.1',
  port: fake.port,
  useSsl: false,
  urlBase: '',
  externalUrl: '',
  token: '',
  libraries: [MOVIES, SHOWS],
  ...overrides,
});

const findMedia = (tmdbId: number, mediaType = MediaType.MOVIE) =>
  getRepository(Media).findOneOrFail({ where: { tmdbId, mediaType } });

describe('Multiple media servers', () => {
  let primary: FakeServer;
  let second: FakeServer;
  let third: FakeServer;

  beforeEach(async () => {
    [primary, second, third] = await Promise.all([
      startFakeServer(),
      startFakeServer(),
      startFakeServer(),
    ]);

    const settings = getSettings();
    settings.main.mediaServerType = MediaServerType.PLEX;
    settings.plex = {
      name: 'Primary',
      machineId: 'primary-machine',
      ip: '127.0.0.1',
      port: primary.port,
      useSsl: false,
      libraries: [MOVIES, SHOWS, DISABLED],
    };
    settings.mediaServers = [];
    settings.radarr = [];
    settings.sonarr = [];
  });

  afterEach(async () => {
    await Promise.all([primary.close(), second.close(), third.close()]);
  });

  describe('scanning', () => {
    it('records which server has a title without mixing up their item IDs', async () => {
      // Plex rating keys are small numbers, so servers do reuse them
      primary.routes = plexRoutes([plexMovie('7', 101)]);
      second.routes = plexRoutes([plexMovie('7', 102), plexMovie('8', 101)]);
      getSettings().mediaServers = [
        additionalServer(second, { token: 'second-token' }),
      ];

      await plexFullScanner.run();

      const both = await findMedia(101);
      assert.equal(both.status, MediaStatus.AVAILABLE);
      assert.equal(both.ratingKey, '7');
      assert.deepEqual(both.plexRatingKeys, ['7']);
      assert.deepEqual(both.mediaServerItems, [
        { serverId: 'second', itemId: '8', is4k: false },
      ]);

      const onlySecond = await findMedia(102);
      assert.equal(onlySecond.status, MediaStatus.AVAILABLE);
      assert.equal(onlySecond.ratingKey, null);
      assert.equal(onlySecond.mediaUrl, undefined);
      assert.deepEqual(onlySecond.mediaServerLinks, [
        {
          serverName: 'Second',
          url: 'https://app.plex.tv/desktop#!/server/second-machine/details?key=%2Flibrary%2Fmetadata%2F7',
          iOSUrl:
            'plex://preplay/?metadataKey=%2Flibrary%2Fmetadata%2F7&server=second-machine',
          is4k: false,
        },
      ]);

      assert.equal(primary.headers[0]['x-plex-token'], '1234');
      assert.equal(second.headers[0]['x-plex-token'], 'second-token');
    });

    it('still scans the other servers when one is unreachable', async () => {
      primary.isDown = true;
      second.isDown = true;
      third.routes = plexRoutes([plexMovie('9', 103)]);
      getSettings().mediaServers = [
        additionalServer(second),
        additionalServer(third, { id: 'third' }),
      ];

      await plexFullScanner.run();

      assert.equal((await findMedia(103)).status, MediaStatus.AVAILABLE);
      assert.equal(plexFullScanner.status().running, false);
    });
  });

  it('can scan a single additional server', async () => {
    primary.routes = plexRoutes([plexMovie('7', 101)]);
    second.routes = plexRoutes([plexMovie('8', 102)]);
    third.routes = plexRoutes([plexMovie('9', 103)]);
    getSettings().mediaServers = [
      additionalServer(second),
      additionalServer(third, { id: 'third' }),
    ];

    await plexFullScanner.run('third');

    assert.equal((await findMedia(103)).status, MediaStatus.AVAILABLE);
    assert.deepEqual([primary.requests, second.requests], [[], []]);
  });

  it('never waits forever for an additional server', () => {
    const server = additionalServer(second);

    assert.ok(createPlexClient(server)['axios'].defaults.timeout);
    assert.ok(createJellyfinClient(server)['axios'].defaults.timeout);
  });

  it('shares one lock between scanners that can overlap', () => {
    assert.equal(plexFullScanner.asyncLock, jellyfinFullScanner.asyncLock);
  });

  describe('a show split over Plex and Jellyfin', () => {
    beforeEach(async () => {
      const show = {
        ratingKey: '20',
        title: 'Split Show',
        type: 'show',
        guid: 'tmdb://200',
        addedAt: 1,
        Children: { Metadata: [{ ratingKey: '21', index: 1 }] },
      };

      primary.routes = {
        ...plexRoutes([]),
        '/library/sections/2/all': container({
          totalSize: 1,
          Metadata: [show],
        }),
        '/library/metadata/20': container({ Metadata: [show] }),
        '/library/metadata/20/children': container({
          Metadata: show.Children.Metadata,
        }),
        '/library/metadata/21/children': container({
          Metadata: [{ ratingKey: '22', Media: PLEX_FILE }],
        }),
      };
      second.routes = {
        '/Items': {
          Items: [
            {
              Id: 'show-id',
              Name: 'Split Show',
              Type: 'Series',
              ProviderIds: { Tmdb: '200' },
            },
          ],
        },
        '/Shows/show-id/Seasons': {
          Items: [{ Id: 'season-2', IndexNumber: 2 }],
        },
        '/Shows/show-id/Episodes': {
          Items: [
            { Id: 'ep', SeasonId: 'season-2', MediaSources: JELLYFIN_FILE },
          ],
        },
      };
      getSettings().mediaServers = [
        additionalServer(second, {
          type: MediaServerType.JELLYFIN,
          token: 'api-key',
          libraries: [SHOWS],
        }),
      ];

      await plexFullScanner.run();
      await jellyfinFullScanner.run();
    });

    const statuses = async () => {
      const media = await findMedia(200, MediaType.TV);
      return [
        media.status,
        ...media.seasons
          .sort((a, b) => a.seasonNumber - b.seasonNumber)
          .map((season) => season.status),
      ];
    };

    it('is fully available once both servers are scanned', async () => {
      assert.deepEqual(await statuses(), [
        MediaStatus.AVAILABLE,
        MediaStatus.AVAILABLE,
        MediaStatus.AVAILABLE,
      ]);
      assert.match(second.headers[0].authorization ?? '', /Token="api-key"/);

      await availabilitySync.run();

      assert.deepEqual(await statuses(), [
        MediaStatus.AVAILABLE,
        MediaStatus.AVAILABLE,
        MediaStatus.AVAILABLE,
      ]);
    });

    it('keeps its seasons while the additional server is unreachable', async () => {
      second.isDown = true;

      await availabilitySync.run();

      assert.deepEqual(await statuses(), [
        MediaStatus.AVAILABLE,
        MediaStatus.AVAILABLE,
        MediaStatus.AVAILABLE,
      ]);
    });

    it('keeps its seasons while the additional server has errors', async () => {
      second.routes = { '/Items': 500 };

      await availabilitySync.run();

      assert.deepEqual(await statuses(), [
        MediaStatus.AVAILABLE,
        MediaStatus.AVAILABLE,
        MediaStatus.AVAILABLE,
      ]);
    });

    it('loses only the season that disappeared', async () => {
      second.routes = { '/Items': { Items: [] } };

      await availabilitySync.run();

      assert.deepEqual(await statuses(), [
        MediaStatus.PARTIALLY_AVAILABLE,
        MediaStatus.AVAILABLE,
        MediaStatus.DELETED,
      ]);
    });
  });

  describe('availability of movies', () => {
    beforeEach(async () => {
      primary.routes = plexRoutes([plexMovie('7', 101)]);
      second.routes = plexRoutes([plexMovie('8', 101)]);
      getSettings().mediaServers = [additionalServer(second)];
      await plexFullScanner.run();
    });

    it('stays available until it is gone from every server', async () => {
      primary.routes = plexRoutes([]);
      await availabilitySync.run();
      assert.equal((await findMedia(101)).status, MediaStatus.AVAILABLE);

      second.routes = plexRoutes([]);
      await availabilitySync.run();
      const media = await findMedia(101);
      assert.equal(media.status, MediaStatus.DELETED);
      assert.equal(media.mediaServerItems, null);
    });

    it('is found again by a scan after its files were removed', async () => {
      const media = await findMedia(101);
      media.status = MediaStatus.DELETED;
      media.resetServiceData(false);
      await getRepository(Media).save(media);
      primary.routes = plexRoutes([]);

      await plexFullScanner.run();

      const found = await findMedia(101);
      assert.equal(found.status, MediaStatus.AVAILABLE);
      assert.equal(found.mediaServerLinks?.length, 1);
    });

    it('asks a server that does not answer only once', async () => {
      second.routes = plexRoutes([plexMovie('8', 101), plexMovie('9', 102)]);
      await plexFullScanner.run();
      primary.routes = plexRoutes([]);
      second.dropsConnections = true;
      second.requests = [];

      await availabilitySync.run();

      assert.equal(second.requests.length, 1);
      for (const tmdbId of [101, 102]) {
        assert.equal((await findMedia(tmdbId)).status, MediaStatus.AVAILABLE);
      }
    });

    it('keeps an item that a scan stored during the availability sync', async () => {
      const stale = await findMedia(101);
      const scanned = await findMedia(101);
      const item = { serverId: 'third', itemId: '5', is4k: false };
      scanned.addMediaServerItem(item);
      await getRepository(Media).save(scanned);
      second.routes = plexRoutes([]);

      await new MediaServerAvailability(undefined, false, false).check(stale);

      assert.deepEqual((await findMedia(101)).mediaServerItems, [item]);
    });

    it('treats a width of 2000 as standard, like the Jellyfin scan', async () => {
      third.routes = {
        '/Items': {
          Items: [
            {
              Id: 'movie-id',
              Name: 'Movie 105',
              Type: 'Movie',
              ProviderIds: { Tmdb: '105' },
              MediaSources: [
                { MediaStreams: [{ Type: 'Video', Width: 2000 }] },
              ],
            },
          ],
        },
      };
      getSettings().radarr = [
        { id: 0, name: '4K', hostname: '127.0.0.1', port: 1, is4k: true },
      ] as RadarrSettings[];
      getSettings().mediaServers = [
        additionalServer(third, {
          type: MediaServerType.JELLYFIN,
          token: 'api-key',
          libraries: [MOVIES],
        }),
      ];
      await jellyfinFullScanner.run();

      const media = await findMedia(105);
      assert.equal(media.status, MediaStatus.AVAILABLE);
      const availability = new MediaServerAvailability(undefined, true, true);
      const [standard] = await availability.check(media);
      assert.equal(standard.exists, true);
    });

    it('ignores servers that were removed from the settings', async () => {
      primary.routes = plexRoutes([]);
      getSettings().mediaServers = [];

      await availabilitySync.run();

      assert.equal((await findMedia(101)).status, MediaStatus.DELETED);
    });
  });

  describe('finished downloads', () => {
    let radarr: FakeServer;
    let sonarr: FakeServer;

    const refreshes = (fake: FakeServer) =>
      fake.requests.filter((request) => /refresh/i.test(request)).sort();

    beforeEach(async () => {
      [radarr, sonarr] = await Promise.all([
        startFakeServer({ '/api/v3/history/since': [] }),
        startFakeServer({ '/api/v3/history/since': [] }),
      ]);
      primary.routes = {
        '/library/sections/1/refresh': {},
        '/library/sections/2/refresh': {},
      };
      second.routes = primary.routes;
      third.routes = { '/Items/1/Refresh': {}, '/Items/2/Refresh': {} };

      const settings = getSettings();
      // Scanning is off on purpose: it must not turn notifications off
      const dvr = { hostname: '127.0.0.1', apiKey: 'key', syncEnabled: false };
      settings.radarr = [
        { ...dvr, id: 0, name: 'Radarr', port: radarr.port },
      ] as RadarrSettings[];
      settings.sonarr = [
        { ...dvr, id: 0, name: 'Sonarr', port: sonarr.port },
      ] as SonarrSettings[];
      settings.mediaServers = [
        additionalServer(second),
        additionalServer(third, {
          id: 'third',
          type: MediaServerType.JELLYFIN,
          token: 'api-key',
        }),
      ];
    });

    afterEach(async () => {
      await Promise.all([radarr.close(), sonarr.close()]);
    });

    const addHistory = (
      fake: FakeServer,
      id: number,
      eventType: string,
      date = new Date()
    ) => {
      fake.routes['/api/v3/history/since'] = [
        ...(fake.routes['/api/v3/history/since'] as object[]),
        { id, eventType, date: date.toISOString() },
      ];
    };

    it('tells every server once about an imported movie', async () => {
      const beforeStart = new Date(Date.now() - 30 * 60 * 1000);
      addHistory(radarr, 1, 'downloadFolderImported', beforeStart);
      await mediaServerNotifier.run();
      assert.deepEqual(refreshes(primary), [], 'old imports are not news');

      addHistory(radarr, 2, 'downloadFolderImported');
      await mediaServerNotifier.run();
      await mediaServerNotifier.run();

      assert.deepEqual(refreshes(primary), ['GET /library/sections/1/refresh']);
      assert.deepEqual(refreshes(second), ['GET /library/sections/1/refresh']);
      assert.deepEqual(
        refreshes(third).map((request) => request.split('?')[0]),
        ['POST /Items/1/Refresh', 'POST /Items/2/Refresh']
      );
    });

    it('notices an import from before the first successful poll', async () => {
      radarr.isDown = true;
      await mediaServerNotifier.run();
      radarr.isDown = false;
      addHistory(radarr, 1, 'downloadFolderImported');
      await mediaServerNotifier.run();
      await mediaServerNotifier.run();

      assert.deepEqual(refreshes(second), ['GET /library/sections/1/refresh']);
    });

    it('does not lose an import when the targets cannot be determined', async () => {
      await mediaServerNotifier.run();
      addHistory(radarr, 1, 'downloadFolderImported');
      const failing = mock.method(getRepository(User), 'findOne', async () => {
        throw new Error('Database is locked');
      });
      await mediaServerNotifier.run();
      assert.equal(failing.mock.callCount(), 1);
      failing.mock.restore();
      assert.deepEqual(refreshes(second), []);

      await mediaServerNotifier.run();

      assert.deepEqual(refreshes(second), ['GET /library/sections/1/refresh']);
    });

    it('refreshes the show libraries for an imported episode', async () => {
      await mediaServerNotifier.run();
      addHistory(sonarr, 1, 'downloadFolderImported');
      await mediaServerNotifier.run();

      assert.deepEqual(refreshes(primary), ['GET /library/sections/2/refresh']);
      assert.deepEqual(refreshes(second), ['GET /library/sections/2/refresh']);
      assert.equal(refreshes(third).length, 2);
    });

    it('ignores downloads that were only grabbed or failed', async () => {
      await mediaServerNotifier.run();
      addHistory(radarr, 1, 'grabbed');
      addHistory(radarr, 2, 'downloadFailed');
      await mediaServerNotifier.run();

      for (const fake of [primary, second, third]) {
        assert.deepEqual(refreshes(fake), []);
      }
    });

    it('notifies the reachable servers and retries the others', async () => {
      await mediaServerNotifier.run();
      second.isDown = true;
      addHistory(radarr, 1, 'downloadFolderImported');
      await mediaServerNotifier.run();

      assert.equal(refreshes(primary).length, 1);
      assert.equal(refreshes(third).length, 2);

      second.isDown = false;
      second.requests = [];
      await mediaServerNotifier.run();
      await mediaServerNotifier.run();

      assert.equal(refreshes(second).length, 1);
      assert.equal(refreshes(primary).length, 1);
    });
  });

  it('lists the Plex users of every Plex server, whoever owns it', async (t) => {
    const sharedWith = (id: string, machineIdentifier: string) => ({
      $: { id, title: id, username: id, email: `${id}@example.com`, thumb: '' },
      Server: [{ $: { machineIdentifier } }],
    });
    t.mock.method(
      PlexTvAPI.prototype,
      'getUsers',
      async function (this: PlexTvAPI) {
        const token = this['axios'].defaults.headers['X-Plex-Token'];

        return {
          MediaContainer: {
            User:
              token === 'other-account'
                ? [sharedWith('3', 'third-machine')]
                : [
                    sharedWith('1', 'second-machine'),
                    sharedWith('2', 'unrelated-machine'),
                  ],
          },
        };
      }
    );
    t.mock.method(PlexTvAPI.prototype, 'getUser', async () => ({
      id: 4,
      title: 'Owner',
      username: 'owner',
      email: 'owner@example.com',
      thumb: '',
    }));
    const userIds = async () =>
      (await getPlexUsersWithAccess('admin-token')).map(({ id }) => id).sort();

    assert.deepEqual(await userIds(), []);

    getSettings().mediaServers = [
      additionalServer(second),
      additionalServer(third, {
        id: 'third',
        serverId: 'third-machine',
        token: 'other-account',
      }),
    ];

    assert.deepEqual(await userIds(), ['1', '3', '4']);
  });
});
