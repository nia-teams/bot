import { deriveSpacePath, validateUserId } from './identity.js';
export const USER_WORKSPACES_COLLECTION = 'user_workspaces';
/** Exactly nine persisted fields; identity-derived projections never belong here. */
export interface UserWorkspaceDoc {
  _id: string;
  fileSystemId: string;
  agenticSpaceId: string;
  accessPointId: string;
  accessPointDomain: string;
  quotaBytes: number;
  quotaFiles: number;
  createdAt: Date;
  updatedAt: Date;
}
export interface WorkspaceCollection {
  findOne(filter: { _id: string }): Promise<UserWorkspaceDoc | null>;
  insertOne(doc: UserWorkspaceDoc): Promise<unknown>;
}
export interface Provisioning {
  createAgenticSpace(input: { userId: string; spacePath: string; quotaBytes: number; quotaFiles: number }): Promise<string>;
  createAccessPoint(agenticSpaceId: string): Promise<string>;
  waitForAccessPointActive(accessPointId: string): Promise<string>;
  deleteAccessPoint(accessPointId: string): Promise<void>;
  deleteAgenticSpace(agenticSpaceId: string): Promise<void>;
}
export interface UserWorkspaceStore {
  ensureUserWorkspace(userId: string): Promise<UserWorkspaceDoc>;
}
export function createUserWorkspaceStore(deps: {
  collection: WorkspaceCollection;
  provisioning: Provisioning;
  config: { fileSystemId: string; quotaBytes: number; quotaFiles: number };
}): UserWorkspaceStore {
  const { collection, provisioning: p, config } = deps;
  const inFlight = new Map<string, Promise<UserWorkspaceDoc>>();
  async function allocate(userId: string): Promise<UserWorkspaceDoc> {
    const existing = await collection.findOne({ _id: userId });
    if (existing) return existing;
    const undo: Array<() => Promise<void>> = [];
    let inserting = false;
    let allocation: UserWorkspaceDoc | undefined;
    let winner: UserWorkspaceDoc | null = null;
    try {
      const agenticSpaceId = await p.createAgenticSpace({ userId, spacePath: deriveSpacePath(userId),
        quotaBytes: config.quotaBytes, quotaFiles: config.quotaFiles });
      undo.push(async () => { if (winner?.agenticSpaceId !== agenticSpaceId) await p.deleteAgenticSpace(agenticSpaceId); });
      const accessPointId = await p.createAccessPoint(agenticSpaceId);
      undo.push(async () => { if (winner?.accessPointId !== accessPointId) await p.deleteAccessPoint(accessPointId); });
      const accessPointDomain = await p.waitForAccessPointActive(accessPointId);
      const now = new Date();
      const doc: UserWorkspaceDoc = { _id: userId, fileSystemId: config.fileSystemId, agenticSpaceId,
        accessPointId, accessPointDomain, quotaBytes: config.quotaBytes, quotaFiles: config.quotaFiles,
        createdAt: now, updatedAt: now };
      allocation = doc;
      inserting = true;
      await collection.insertOne(doc);
      return doc;
    } catch (error) {
      // Resolve an ambiguous Mongo acknowledgement BEFORE deleting potentially committed resources.
      if (inserting) {
        try { winner = await collection.findOne({ _id: userId }); }
        catch (readError) { throw new AggregateError([error, readError], 'Commit uncertain; reconciliation required, resources retained'); }
        if (winner && winner.agenticSpaceId === allocation?.agenticSpaceId &&
            winner.accessPointId === allocation.accessPointId &&
            winner.accessPointDomain === allocation.accessPointDomain) return winner;
      }
      const failures: unknown[] = [];
      for (const rollback of undo.reverse()) {
        try { await rollback(); } catch (failure) { failures.push(failure); }
      }
      if (failures.length) throw new AggregateError([error, ...failures], `Provisioning workspace for ${userId} failed; compensation requires reconciliation`);
      if (winner) return winner;
      throw error;
    }
  }
  return {
    ensureUserWorkspace(userId) {
      validateUserId(userId);
      let pending = inFlight.get(userId);
      if (!pending) {
        pending = allocate(userId).finally(() => { inFlight.delete(userId); });
        inFlight.set(userId, pending);
      }
      return pending;
    },
  };
}
