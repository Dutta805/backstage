// packages/backend/src/modules/catalog-monorepo-gitlab/index.ts
import { createBackendModule } from '@backstage/backend-plugin-api';
import { catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node/alpha';
import { coreServices } from '@backstage/backend-plugin-api';
import { MonorepoGitlabEntityProvider } from './MonorepoGitlabEntityProvider';

export const catalogModuleMonorepoGitlab = createBackendModule({
  pluginId: 'catalog',
  moduleId: 'monorepo-gitlab',
  register(env) {
    env.registerInit({
      deps: {
        catalog: catalogProcessingExtensionPoint,
        config: coreServices.rootConfig,
        logger: coreServices.logger,
      },
      async init({ catalog, config, logger }) {
        const providers = MonorepoGitlabEntityProvider.fromConfig({
          config,
          logger,
        });

        for (const p of providers) {
          catalog.addEntityProvider(p);
        }
      },
    });
  },
});