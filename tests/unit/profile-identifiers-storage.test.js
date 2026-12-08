// @vitest-environment node
import { Miniflare } from 'miniflare';
import { afterEach, describe, expect, it } from 'vitest';
import { StorageFactory, SettingsCache, ensureD1Schema, initializeCloudflareStorage } from '../../functions/storage-adapter.js';
import { handleTsubsSave } from '../../functions/modules/api-handler.js';
import { handleTsubRequest } from '../../functions/modules/subscription/main-handler.js';

describe('public identifier rotation on SQL storage', () => {
  let runtime;
  afterEach(async () => { SettingsCache.clear(); await runtime?.dispose(); });
  it.each(['d1', 'sqlite'])('revokes cached old links and preserves internal records on %s', async type => {
    runtime = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } }', d1Databases: ['DB'] });
    const db = await runtime.getD1Database('DB');
    const env = type === 'd1' ? { TSUB_DB: db } : { TSUB_PLATFORM: 'server', TSUB_STORAGE_TYPE: 'sqlite', TSUB_SQL_DB: db };
    if (type === 'd1') await initializeCloudflareStorage(env);
    else await ensureD1Schema(db);
    const storage = await StorageFactory.getActiveAdapter(env);
    await storage.put('worker_settings_v1', { profileToken: 'profiles', enableTrafficNode: false, enableAccessLog: false });
    const profile = { id: 'stable', customId: 'old-public', name: 'Temporary', enabled: true, subscriptions: [], manualNodes: [] };
    await storage.putProfile(profile);
    await storage.put('node_cache_profile_old-public', { nodes: 'cached' });
    const save = profiles => handleTsubsSave(new Request('https://example.test/api/tsubs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tsubs: [], profiles }) }), env);
    expect((await save([{ ...profile, customId: 'new-public' }])).status).toBe(200);
    expect(await storage.get('node_cache_profile_old-public')).toBeNull();
    expect(await storage.getProfileById('stable')).toMatchObject({ id: 'stable', customId: 'new-public' });
    const read = id => handleTsubRequest({ request: new Request('https://example.test/sub/profiles/' + id + '?target=nodes', { headers: { 'User-Agent': 'ClashMeta' } }), env, waitUntil() {} });
    expect((await read('old-public')).status).toBe(404);
    expect((await read('stable')).status).toBe(404);
    expect((await read('new-public')).status).not.toBe(404);
    expect((await save([{ ...profile, customId: 'other' }, { ...profile, id: 'other', customId: '' }])).status).toBe(409);
    expect((await save([{ ...profile, customId: '' }])).status).toBe(200);
    expect((await read('new-public')).status).toBe(404);
    expect((await read('stable')).status).not.toBe(404);
  }, 30_000);
});
