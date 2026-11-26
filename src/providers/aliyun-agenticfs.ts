import type { Db } from 'mongodb';
import type { WorkspaceProvider } from './types.js';
import { requireAliyunWorkspaceConfig, type AliyunWorkspaceConfig } from '../config.js';
import { createInfrastructure } from '../infrastructure.js';
import { createUserWorkspaceStore, USER_WORKSPACES_COLLECTION, type UserWorkspaceDoc, type UserWorkspaceStore } from '../user-workspace-store.js';
import { createAcsSandbox, createE2bLifecycle, type AcsSandbox } from '../acs-sandbox.js';
import { validateUserId } from '../identity.js';
export interface AliyunAgenticFsWorkspaceProvider extends WorkspaceProvider {
  readonly userWorkspaceStore: UserWorkspaceStore;
  readonly acsSandbox: AcsSandbox;
}
export function createAliyunAgenticFsProvider(deps: {
  userWorkspaceStore: UserWorkspaceStore;
  acsSandbox: AcsSandbox;
}): AliyunAgenticFsWorkspaceProvider {
  return {
    name: 'aliyun-agenticfs', ...deps,
    async ensure(userId) {
      validateUserId(userId);
      const workspace = await deps.userWorkspaceStore.ensureUserWorkspace(userId);
      if (workspace._id !== userId) throw new Error('Workspace ownership mismatch');
      const sandbox = await deps.acsSandbox.ensure(userId, workspace);
      return { userId, sandbox, metadata: { ...workspace } };
    },
    async release(userId) { validateUserId(userId); await deps.acsSandbox.release(userId); },
  };
}
/** Only this provider touches the user_workspaces collection or Alibaba infrastructure. */
export function createAliyunAgenticFsProviderFromInfra(input: Partial<AliyunWorkspaceConfig>, db: Db): AliyunAgenticFsWorkspaceProvider {
  const config = requireAliyunWorkspaceConfig(input);
  const infrastructure = createInfrastructure(config);
  return createAliyunAgenticFsProvider({
    userWorkspaceStore: createUserWorkspaceStore({
      collection: db.collection<UserWorkspaceDoc>(USER_WORKSPACES_COLLECTION),
      provisioning: infrastructure, config,
    }),
    acsSandbox: createAcsSandbox(config, createE2bLifecycle(config), infrastructure),
  });
}
