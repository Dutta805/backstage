import {
  LoggerService,
  SchedulerService,
  SchedulerServiceTaskRunner,
} from '@backstage/backend-plugin-api';
import { Config } from '@backstage/config';
import { LocationSpec } from '@backstage/plugin-catalog-common';
import {
  EntityProvider,
  EntityProviderConnection,
  locationSpecToLocationEntity,
} from '@backstage/plugin-catalog-node';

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
};

type ScheduleDefaults = Required<NonNullable<MonorepoGitlabEntityProviderConfig['schedule']>>;

export class MonorepoGitlabEntityProvider implements EntityProvider {
  private readonly id: string;
  private readonly config: MonorepoGitlabEntityProviderConfig;
  private readonly logger: LoggerService;
  private readonly client: GitlabBackendClient;

  private connection?: EntityProviderConnection;
  private readonly taskRunner: SchedulerServiceTaskRunner;

  static fromConfig(options: {
    config: Config;
    logger: LoggerService;
    scheduler: SchedulerService;
  }): MonorepoGitlabEntityProvider[] {
    const { config, logger, scheduler } = options;

    const providerConfigs =
      config.getOptionalConfigArray('catalog.providers.gitlab.monorepoProvider') ??
      [];

    return providerConfigs.map(cfg => {
      const id = cfg.getString('id');
      const host = cfg.getString('host');
      const token = cfg.getString('token');

      const groupsConfig = cfg.getConfig('groupsConfig');
      const groupsConfigBlock = {
        projectPath: groupsConfig.getString('projectPath'),
        ref: groupsConfig.getString('ref'),
        filePath: groupsConfig.getString('filePath'),
      };

      const scheduleCfg = cfg.getOptionalConfig('schedule');
      const scheduleFromYaml = scheduleCfg
        ? {
            frequency: scheduleCfg.getOptionalConfig('frequency')
              ? {
                  minutes: scheduleCfg.getOptionalConfig('frequency')?.getOptionalNumber('minutes'),
                  hours: scheduleCfg.getOptionalConfig('frequency')?.getOptionalNumber('hours'),
                  days: scheduleCfg.getOptionalConfig('frequency')?.getOptionalNumber('days'),
                }
              : undefined,
            timeout: scheduleCfg.getOptionalConfig('timeout')
              ? {
                  minutes: scheduleCfg.getOptionalConfig('timeout')?.getOptionalNumber('minutes'),
                  hours: scheduleCfg.getOptionalConfig('timeout')?.getOptionalNumber('hours'),
                }
              : undefined,
            initialDelay: scheduleCfg.getOptionalConfig('initialDelay')
              ? {
                  seconds:
                    scheduleCfg.getOptionalConfig('initialDelay')?.getOptionalNumber('seconds'),
                  minutes:
                    scheduleCfg.getOptionalConfig('initialDelay')?.getOptionalNumber('minutes'),
                }
              : undefined,
          }
        : undefined;

      const providerConfig: MonorepoGitlabEntityProviderConfig = {
        id,
        host,
        token,
        groupsConfig: groupsConfigBlock,
        branch: cfg.getOptionalString('branch') ?? undefined,
        entityFilename: cfg.getOptionalString('entityFilename') ?? 'catalog-info.yaml',
        skipForkedRepos: cfg.getOptionalBoolean('skipForkedRepos') ?? true,
        includeArchivedRepos: cfg.getOptionalBoolean('includeArchivedRepos') ?? false,
        includePaths: cfg.getOptionalStringArray('includePaths') ?? ['**/catalog-info.yaml'],
        schedule: scheduleFromYaml,
      };

      // GitlabDiscovery pattern: schedule comes from scheduler runner
      const taskRunner = scheduler.createScheduledTaskRunner({
        frequency: providerConfig.schedule?.frequency?.minutes
          ? { minutes: providerConfig.schedule.frequency.minutes }
          : { minutes: 5 },
        timeout: providerConfig.schedule?.timeout?.minutes
          ? { minutes: providerConfig.schedule.timeout.minutes }
          : { minutes: 30 },
        initialDelay: providerConfig.schedule?.initialDelay?.seconds
          ? { seconds: providerConfig.schedule.initialDelay.seconds }
          : { seconds: 10 },
      });

      return new MonorepoGitlabEntityProvider(providerConfig, logger, taskRunner);
    });
  }

  private constructor(
    config: MonorepoGitlabEntityProviderConfig,
    logger: LoggerService,
    taskRunner: SchedulerServiceTaskRunner,
  ) {
    this.id = config.id;
    this.config = config;
    this.logger = logger.child({ target: this.getProviderName(), id: config.id });
    this.taskRunner = taskRunner;

    const apiBase = `https://${this.config.host}/api/v4`;
    this.client = new GitlabBackendClient(apiBase, this.config.token);
    this.logger.info(`Initialized MonorepoGitlabEntityProvider: ${this.id}`);
  }

  getProviderName(): string {
    return `monorepo-gitlab:${this.id}`;
  }

  async connect(connection: EntityProviderConnection): Promise<void> {
    this.connection = connection;

    // GitlabDiscovery approach: run scheduled runner
    await this.taskRunner.run({
      id: `${this.getProviderName()}:refresh`,
      fn: async () => {
        try {
          await this.refresh();
        } catch (e) {
          this.logger.error(`Refresh failed: ${String(e)}`, e as Error);
        }
      },
    });
  }

  private async refresh(): Promise<void> {
    if (!this.connection) {
      throw new Error('MonorepoGitlabEntityProvider not connected');
    }

    const groupsConfig = await this.fetchGroupsConfig();
    this.logger.info(`Loaded config with ${groupsConfig.groups.length} group(s)`);

    const locations: LocationSpec[] = [];

    for (const group of groupsConfig.groups) {
      this.logger.info(`Processing group: ${group.path}`);

      const groupLocations = await this.processGroup(group);
      locations.push(...groupLocations);
    }

    // **This is the key bit**: create Location entities with stable locationKey (provider name),
    // same as GitlabDiscoveryEntityProvider does. :contentReference[oaicite:5]{index=5}
    await this.connection.applyMutation({
      type: 'full',
      entities: locations.map(location => ({
        locationKey: this.getProviderName(),
        entity: locationSpecToLocationEntity({ location }),
      })),
    });

    this.logger.info(`Applied ${locations.length} location(s)`);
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
    const locations: LocationSpec[] = [];

    // projects in group
    const projects = await this.client.listGroupProjects(group.path, {
      includeSubgroups: false, // we handle subgroups ourselves
      includeArchived: this.config.includeArchivedRepos ?? false,
      skipForked: this.config.skipForkedRepos ?? true,
    });

    for (const project of projects) {
      const projectLocations = await this.processProject(project, group);
      locations.push(...projectLocations);
    }

    // subgroups recursively
    if (group.includeSubgroups) {
      const subgroups = await this.client.listSubgroups(group.path);
      for (const sg of subgroups) {
        const subgroupGroupConfig: MonorepoGroupConfig = {
          ...group,
          path: sg.full_path,
        };
        const sgLocations = await this.processGroup(subgroupGroupConfig);
        locations.push(...sgLocations);
      }
    }

    return locations;
  }

  private async processProject(
    project: GitlabProject,
    group: MonorepoGroupConfig,
  ): Promise<LocationSpec[]> {
    const branch = group.branch || project.default_branch || this.config.branch || 'main';

    const includePaths = group.includePaths?.length
      ? group.includePaths
      : this.config.includePaths ?? ['**/catalog-info.yaml'];

    const locations: LocationSpec[] = [];

    for (const pattern of includePaths) {
      const files = await this.client.findFilesByPattern(project.id, pattern, branch);

      for (const file of files) {
        // IMPORTANT: match GitlabDiscovery URL format exactly :contentReference[oaicite:6]{index=6}
        const target = `${project.web_url}/-/blob/${branch}/${file.path}`;

        locations.push({
          type: 'url',
          target,
          presence: 'optional',
        });
      }
    }

    return locations;
  }
}