// packages/backend/src/plugins/catalog-monorepo-gitlab/index.ts
import { coreServices, createBackendModule } from '@backstage/backend-plugin-api';
import { catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node/alpha';
import { MonorepoGitlabEntityProvider } from './MonorepoGitlabEntityProvider';
import { GitlabBackendClient } from './GitlabBackendClient';

export const catalogModuleMonorepoGitlab = createBackendModule({
  pluginId: 'catalog',
  moduleId: 'monorepo-gitlab',
  register(env) {
    env.registerInit({
      deps: {
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        scheduler: coreServices.scheduler,
        catalog: catalogProcessingExtensionPoint,
      },
      async init({ config, logger, scheduler, catalog }) {
        const providerConfig = config.getConfig('catalog.providers.monorepoProvider');

        const host = providerConfig.getString('host');
        const token = providerConfig.getString('token');

        const backstageBaseUrl = providerConfig.getOptionalString('backstageBaseUrl') ?? config.getString('backend.baseUrl');
        const backstageCatalogBearerToken =
          providerConfig.getOptionalString('backstageCatalogBearerToken') ??
          process.env.BACKSTAGE_CATALOG_BEARER_TOKEN;

        if (!backstageCatalogBearerToken) {
          logger.warn(
            '[monorepo-gitlab] BACKSTAGE_CATALOG_BEARER_TOKEN not set. Locations will NOT be registered into /api/catalog/locations; UI may allow re-import.',
          );
        }

        const gitlabClient = new GitlabBackendClient({
          host,
          token,
          logger,
        });

        const provider = MonorepoGitlabEntityProvider.fromConfig({
          providerConfig,
          logger,
          scheduler,
          gitlabClient,
          backstageBaseUrl,
          backstageCatalogBearerToken,
        });

        catalog.addEntityProvider(provider);
      },
    });
  },
});