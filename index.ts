import { coreServices, createBackendModule } from '@backstage/backend-plugin-api';
import { catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node/alpha';
import { MonorepoGitlabEntityProvider } from './providers/MonorepoGitlabEntityProvider';

export const catalogMonorepoGitlabModule = createBackendModule({
  pluginId: 'catalog',
  moduleId: 'catalog-monorepo-gitlab',
  register(env) {
    env.registerInit({
      deps: {
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        scheduler: coreServices.scheduler,
        catalog: catalogProcessingExtensionPoint,
      },
      async init({ config, logger, scheduler, catalog }) {
        const providers = MonorepoGitlabEntityProvider.fromConfig({
          config,
          logger,
          scheduler,
        });

        for (const p of providers) {
          catalog.addEntityProvider(p);
        }
      },
    });
  },
});