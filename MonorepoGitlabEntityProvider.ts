// packages/backend/src/plugins/catalog-monorepo-gitlab/MonorepoGitlabEntityProvider.ts
import { LoggerService, SchedulerService } from '@backstage/backend-plugin-api';
import { EntityProvider, EntityProviderConnection } from '@backstage/plugin-catalog-node';
import { LocationSpec } from '@backstage/plugin-catalog-common';
import { locationSpecToLocationEntity } from '@backstage/plugin-catalog-node';
import fetch from 'node-fetch';
import { GitlabBackendClient } from './GitlabBackendClient';

type RemoteGroupsConfig = {
  projectPath: string; // repo that contains monorepo-config.json
  ref: string;
  filePath: string;
};

type MonorepoConfigJson = {
  version: number;
  groups: Array<{
    path: string; // group full path
    includeSubgroups?: boolean;
    branch?: string;
    includePaths: string[]; // e.g. ["**/catalog-info.yaml"]
  }>;
};

type FromConfigOpts = {
  providerConfig: any; // Config instance from @backstage/config
  logger: LoggerService;
  scheduler: SchedulerService;
  gitlabClient: GitlabBackendClient;
  backstageBaseUrl: string;
  backstageCatalogBearerToken?: string;
};

export class MonorepoGitlabEntityProvider implements EntityProvider {
  private connection?: EntityProviderConnection;

  private readonly logger: LoggerService;
  private readonly scheduler: SchedulerService;
  private readonly gitlab: GitlabBackendClient;

  private readonly providerName: string;
  private readonly host: string;

  private readonly entityFilename: string;
  private readonly skipForkedRepos: boolean;
  private readonly skipArchivedRepos: boolean;

  private readonly groupsConfig: RemoteGroupsConfig;

  private readonly scheduleFrequencyMs: number;
  private readonly initialDelayMs: number;
  private readonly timeoutMs: number;

  private readonly backstageBaseUrl: string;
  private readonly backstageCatalogBearerToken?: string;

  static fromConfig(opts: FromConfigOpts): MonorepoGitlabEntityProvider {
    const providerName = opts.providerConfig.getOptionalString('id') ?? 'monorepoProvider';

    const scheduleCfg = opts.providerConfig.getOptionalConfig('schedule');
    const frequencyMinutes = scheduleCfg?.getOptionalNumber('frequency.minutes') ?? 5;
    const initialDelaySeconds = scheduleCfg?.getOptionalNumber('initialDelay.seconds') ?? 10;

    // Your screenshot shows timeout: { hours: 1 } – support that
    const timeoutHours = scheduleCfg?.getOptionalNumber('timeout.hours') ?? 1;

    const groupsCfg = opts.providerConfig.getConfig('groupsConfig');

    return new MonorepoGitlabEntityProvider({
      providerName,
      logger: opts.logger,
      scheduler: opts.scheduler,
      gitlab: opts.gitlabClient,
      host: opts.providerConfig.getString('host'),

      entityFilename: opts.providerConfig.getOptionalString('entityFilename') ?? 'catalog-info.yaml',
      skipForkedRepos: opts.providerConfig.getOptionalBoolean('skipForkedRepos') ?? true,
      skipArchivedRepos: opts.providerConfig.getOptionalBoolean('skipArchivedRepos') ?? true,

      groupsConfig: {
        projectPath: groupsCfg.getString('projectPath'),
        ref: groupsCfg.getString('ref'),
        filePath: groupsCfg.getString('filePath'),
      },

      scheduleFrequencyMs: frequencyMinutes * 60_000,
      initialDelayMs: initialDelaySeconds * 1000,
      timeoutMs: timeoutHours * 60 * 60 * 1000,

      backstageBaseUrl: opts.backstageBaseUrl,
      backstageCatalogBearerToken: opts.backstageCatalogBearerToken,
    });
  }

  private constructor(private readonly opts: any) {
    this.providerName = opts.providerName;
    this.logger = opts.logger;
    this.scheduler = opts.scheduler;
    this.gitlab = opts.gitlab;
    this.host = opts.host;

    this.entityFilename = opts.entityFilename;
    this.skipForkedRepos = opts.skipForkedRepos;
    this.skipArchivedRepos = opts.skipArchivedRepos;

    this.groupsConfig = opts.groupsConfig;

    this.scheduleFrequencyMs = opts.scheduleFrequencyMs;
    this.initialDelayMs = opts.initialDelayMs;
    this.timeoutMs = opts.timeoutMs;

    this.backstageBaseUrl = opts.backstageBaseUrl;
    this.backstageCatalogBearerToken = opts.backstageCatalogBearerToken;
  }

  getProviderName(): string {
    return `monorepo-gitlab:${this.providerName}`;
  }

  async connect(connection: EntityProviderConnection): Promise<void> {
    this.connection = connection;

    // Schedule refresh
    await this.scheduler.scheduleTask({
      id: this.getProviderName(),
      frequency: { milliseconds: this.scheduleFrequencyMs },
      timeout: { milliseconds: this.timeoutMs },
      initialDelay: { milliseconds: this.initialDelayMs },
      fn: async () => {
        await this.refresh();
      },
    });

    this.logger.info(`[${this.getProviderName()}] scheduled refresh registered`);
  }

  private gitlabBlobUrl(projectPath: string, ref: string, filePath: string): string {
    // This is the “blob” URL that Backstage GitLab integration can read
    return `https://${this.host}/${projectPath}/-/blob/${encodeURIComponent(ref)}/${filePath}`;
  }

  private async readRemoteMonorepoConfig(): Promise<MonorepoConfigJson> {
    const raw = await this.gitlab.getFile({
      projectPath: this.groupsConfig.projectPath,
      ref: this.groupsConfig.ref,
      filePath: this.groupsConfig.filePath,
    });

    try {
      return JSON.parse(raw) as MonorepoConfigJson;
    } catch (e) {
      throw new Error(
        `Failed to parse ${this.groupsConfig.projectPath}@${this.groupsConfig.ref}:${this.groupsConfig.filePath} as JSON: ${(e as Error).message}`,
      );
    }
  }

  /**
   * ✅ This is the missing piece for your issue:
   * register into the Location Store (what /api/catalog/locations and /create uses)
   */
  private async upsertLocationsInLocationStore(locations: LocationSpec[]): Promise<void> {
    if (!this.backstageCatalogBearerToken) return;

    const existing = await fetch(`${this.backstageBaseUrl}/api/catalog/locations`, {
      headers: { Authorization: `Bearer ${this.backstageCatalogBearerToken}` },
    });

    if (!existing.ok) {
      const t = await existing.text().catch(() => '');
      this.logger.warn(`[${this.getProviderName()}] Failed to list locations: ${existing.status} ${t}`);
      return;
    }

    const existingJson = (await existing.json()) as Array<{ data: { target: string; type: string } }>;
    const existingSet = new Set(existingJson.map(e => `${e.data.type}::${e.data.target}`));

    const toCreate = locations.filter(l => !existingSet.has(`${l.type}::${l.target}`));
    if (!toCreate.length) {
      this.logger.debug(`[${this.getProviderName()}] No new locations to register`);
      return;
    }

    this.logger.info(`[${this.getProviderName()}] Registering ${toCreate.length} new locations into Location Store`);

    for (const loc of toCreate) {
      const resp = await fetch(`${this.backstageBaseUrl}/api/catalog/locations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.backstageCatalogBearerToken}`,
        },
        body: JSON.stringify({
          type: loc.type,
          target: loc.target,
        }),
      });

      // If it races, 409 can happen; ignore
      if (!resp.ok && resp.status !== 409) {
        const t = await resp.text().catch(() => '');
        this.logger.warn(
          `[${this.getProviderName()}] Failed to create location ${loc.type}:${loc.target} -> ${resp.status} ${t}`,
        );
      }
    }
  }

  async refresh(): Promise<void> {
    if (!this.connection) throw new Error('Provider not connected');

    const started = Date.now();
    this.logger.info(`[${this.getProviderName()}] Refresh started`);

    const cfg = await this.readRemoteMonorepoConfig();

    const allLocations: LocationSpec[] = [];

    for (const group of cfg.groups ?? []) {
      const groupPath = group.path;
      const includeSubgroups = !!group.includeSubgroups;
      const ref = group.branch ?? 'main';

      const includePatterns = group.includePaths?.length ? group.includePaths : [`**/${this.entityFilename}`];

      const projects = await this.gitlab.listGroupProjects(groupPath, { includeSubgroups });

      for (const p of projects) {
        if (this.skipArchivedRepos && p.archived) continue;
        if (this.skipForkedRepos && p.forked_from_project) continue;

        for (const pattern of includePatterns) {
          const paths = await this.gitlab.findFilesByPattern(p.id, pattern, ref);
          for (const filePath of paths) {
            const target = this.gitlabBlobUrl(p.path_with_namespace, ref, filePath);
            allLocations.push({ type: 'url', target });
          }
        }
      }
    }

    // ✅ Key fix: register into Location Store so /api/catalog/locations + /create can detect it
    await this.upsertLocationsInLocationStore(allLocations);

    // Keep your existing behavior too: emit Location entities (useful for bookkeeping/searching)
    await this.connection.applyMutation({
      type: 'full',
      entities: allLocations.map(location => ({
        locationKey: this.getProviderName(),
        entity: locationSpecToLocationEntity({ location }),
      })),
    });

    this.logger.info(
      `[${this.getProviderName()}] Refresh finished: ${allLocations.length} locations, ${(Date.now() - started) / 1000}s`,
    );
  }
}