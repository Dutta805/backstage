// packages/backend/src/modules/catalog-monorepo-gitlab/MonorepoGitlabEntityProvider.ts
import {
  EntityProvider,
  EntityProviderConnection,
} from '@backstage/plugin-catalog-node';
import { LoggerService } from '@backstage/backend-plugin-api';
import { LocationSpec } from '@backstage/plugin-catalog-common';
import { locationSpecToLocationEntity } from '@backstage/plugin-catalog-node';
import { Config } from '@backstage/config';
import fetch from 'cross-fetch';
import { GitlabBackendClient, GitlabProject } from './GitlabBackendClient';

export type MonorepoGroupConfig = {
  path: string;
  includeSubgroups: boolean;
  branch: string;
  includePaths: string[];
};

export type MonorepoGroupsConfig = {
  version: number;
  groups: MonorepoGroupConfig[];
};

export type MonorepoGitlabEntityProviderConfig = {
  id: string;
  host: string;
  token: string;

  groupsConfig: {
    projectPath: string;
    ref: string;
    filePath: string;
  };

  branch?: string;
  entityFilename?: string;
  skipForkedRepos?: boolean;
  includeArchivedRepos?: boolean;
  includePaths?: string[];

  schedule?: {
    frequency?: { minutes?: number; hours?: number; days?: number };
    timeout?: { minutes?: number; hours?: number };
    initialDelay?: { seconds?: number; minutes?: number };
  };

  /** NEW: baseUrl of your backstage backend, e.g. http://localhost:7007 */
  backstageBaseUrl: string;

  /** NEW: a backend token that is allowed to call POST /api/catalog/locations */
  backstageCatalogBearerToken: string;
};

export class MonorepoGitlabEntityProvider implements EntityProvider {
  private connection?: EntityProviderConnection;
  private readonly client: GitlabBackendClient;

  constructor(
    private readonly config: MonorepoGitlabEntityProviderConfig,
    private readonly logger: LoggerService,
  ) {
    const apiBase = `https://${config.host}/api/v4`;
    this.client = new GitlabBackendClient(apiBase, config.token);

    this.logger.info(`Initialized MonorepoGitlabEntityProvider: ${config.id}`);
  }

  static fromConfig(options: {
    config: Config;
    logger: LoggerService;
  }): MonorepoGitlabEntityProvider[] {
    const cfg = options.config.getConfig('catalog.providers.gitlab.monorepoProvider');

    const providerConfig: MonorepoGitlabEntityProviderConfig = {
      id: cfg.getOptionalString('id') ?? 'monorepoProvider',
      host: cfg.getString('host'),
      token: cfg.getString('token'),
      groupsConfig: {
        projectPath: cfg.getString('groupsConfig.projectPath'),
        ref: cfg.getString('groupsConfig.ref'),
        filePath: cfg.getString('groupsConfig.filePath'),
      },
      branch: cfg.getOptionalString('branch') ?? 'main',
      entityFilename: cfg.getOptionalString('entityFilename') ?? 'catalog-info.yaml',
      skipForkedRepos: cfg.getOptionalBoolean('skipForkedRepos') ?? true,
      includeArchivedRepos: cfg.getOptionalBoolean('includeArchivedRepos') ?? false,
      includePaths: cfg.getOptionalStringArray('includePaths') ?? ['**/catalog-info.yaml'],
      schedule: cfg.getOptionalConfig('schedule')
        ? {
            frequency: cfg.getOptionalConfig('schedule.frequency')
              ? {
                  minutes: cfg.getOptionalNumber('schedule.frequency.minutes') ?? undefined,
                  hours: cfg.getOptionalNumber('schedule.frequency.hours') ?? undefined,
                  days: cfg.getOptionalNumber('schedule.frequency.days') ?? undefined,
                }
              : undefined,
            timeout: cfg.getOptionalConfig('schedule.timeout')
              ? {
                  minutes: cfg.getOptionalNumber('schedule.timeout.minutes') ?? undefined,
                  hours: cfg.getOptionalNumber('schedule.timeout.hours') ?? undefined,
                }
              : undefined,
            initialDelay: cfg.getOptionalConfig('schedule.initialDelay')
              ? {
                  seconds: cfg.getOptionalNumber('schedule.initialDelay.seconds') ?? undefined,
                  minutes: cfg.getOptionalNumber('schedule.initialDelay.minutes') ?? undefined,
                }
              : undefined,
          }
        : undefined,

      // NEW (required for fixing the location/import UX)
      backstageBaseUrl: cfg.getString('backstageBaseUrl'),
      backstageCatalogBearerToken: cfg.getString('backstageCatalogBearerToken'),
    };

    // Returning array keeps parity with other providers, and allows future multi-id config.
    return [new MonorepoGitlabEntityProvider(providerConfig, options.logger)];
  }

  getProviderName(): string {
    return `monorepo-gitlab-${this.config.id}`;
  }

  async connect(connection: EntityProviderConnection): Promise<void> {
    this.connection = connection;
    this.logger.info(`Connected ${this.getProviderName()}`);
  }

  async refresh(): Promise<void> {
    if (!this.connection) {
      throw new Error('MonorepoGitlabEntityProvider not connected');
    }

    const groupsConfig = await this.fetchGroupsConfig();
    this.logger.info(`Loaded remote groups config: ${groupsConfig.groups.length} group(s)`);

    const allLocations: LocationSpec[] = [];

    for (const group of groupsConfig.groups) {
      this.logger.info(`Processing group: ${group.path}`);

      const groupLocations = await this.processGroup(group);
      allLocations.push(...groupLocations);
    }

    // 1) Your existing approach: publish Location ENTITIES via applyMutation
    await this.connection.applyMutation({
      type: 'full',
      entities: allLocations.map(location => ({
        locationKey: this.getProviderName(),
        entity: locationSpecToLocationEntity({ location }),
      })),
    });

    // 2) FIX for Import/Refresh + /api/catalog/locations:
    // Register these discovered URLs as real "locations" in LocationService too.
    await this.syncDiscoveredLocationsToLocationService(allLocations);

    this.logger.info(
      `Refresh completed: published ${allLocations.length} location(s)`,
    );
  }

  private async fetchGroupsConfig(): Promise<MonorepoGroupsConfig> {
    const raw = await this.client.getRawFile(
      this.config.groupsConfig.projectPath,
      this.config.groupsConfig.filePath,
      this.config.groupsConfig.ref,
    );

    const parsed = JSON.parse(raw) as MonorepoGroupsConfig;
    if (!parsed.version || !Array.isArray(parsed.groups)) {
      throw new Error('Invalid monorepo-config.json structure');
    }
    return parsed;
  }

  private async processGroup(group: MonorepoGroupConfig): Promise<LocationSpec[]> {
    const out: LocationSpec[] = [];

    // projects directly under group.path
    const projects = await this.client.listGroupProjects(group.path, {
      includeSubgroups: false, // we handle subgroups ourselves if includeSubgroups=true
      includeArchived: this.config.includeArchivedRepos ?? false,
      skipForked: this.config.skipForkedRepos ?? true,
    });

    for (const project of projects) {
      const locations = await this.processProject(project, group);
      out.push(...locations);
    }

    if (group.includeSubgroups) {
      const subgroups = await this.client.listSubgroups(group.path);
      for (const sg of subgroups) {
        // recurse subgroup projects
        const sgProjects = await this.client.listGroupProjects(sg.full_path, {
          includeSubgroups: false,
          includeArchived: this.config.includeArchivedRepos ?? false,
          skipForked: this.config.skipForkedRepos ?? true,
        });

        for (const project of sgProjects) {
          const locations = await this.processProject(project, group);
          out.push(...locations);
        }
      }
    }

    return out;
  }

  private async processProject(
    project: GitlabProject,
    group: MonorepoGroupConfig,
  ): Promise<LocationSpec[]> {
    const locations: LocationSpec[] = [];

    // pick branch: group override > provider config > project default > main
    const branch = group.branch || this.config.branch || project.default_branch || 'main';
    const includePaths = group.includePaths?.length
      ? group.includePaths
      : this.config.includePaths ?? ['**/catalog-info.yaml'];

    for (const pattern of includePaths) {
      const matches = await this.client.findFilesByPattern(project.id, pattern, branch);

      for (const file of matches) {
        // IMPORTANT: keep your existing URL style (GitLab blob URL).
        // (If you later want to make it even more "reader-friendly", you can switch to raw URLs.)
        const locationUrl = `https://${this.config.host}/${project.path_with_namespace}/-/blob/${branch}/${file.path}`;

        locations.push({
          type: 'url',
          target: locationUrl,
          presence: 'optional',
        });
      }
    }

    return locations;
  }

  /**
   * This is the missing piece for your UX issue.
   * Import/Refresh uses LocationService entries, returned by /api/catalog/locations.
   * So we also register each discovered URL as a "real location".
   */
  private async syncDiscoveredLocationsToLocationService(
    locations: LocationSpec[],
  ): Promise<void> {
    const uniqueTargets = Array.from(new Set(locations.map(l => l.target)));

    for (const target of uniqueTargets) {
      try {
        const resp = await fetch(`${this.config.backstageBaseUrl}/api/catalog/locations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.backstageCatalogBearerToken}`,
          },
          body: JSON.stringify({
            type: 'url',
            target,
            presence: 'optional',
          }),
        });

        // 409 usually means "already exists" (depends on version); treat as ok.
        if (resp.status === 409) continue;

        if (!resp.ok) {
          const body = await resp.text().catch(() => '');
          this.logger.warn(`Failed to register location ${target}: ${resp.status} ${body}`);
          continue;
        }
      } catch (e) {
        this.logger.warn(`Failed to register location ${target}: ${String(e)}`);
      }
    }
  }
}