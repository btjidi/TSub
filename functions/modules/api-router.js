/**
 * API路由处理模块
 * 处理所有API请求的路由分发
 */

import { StorageFactory, DataMigrator } from '../storage-adapter.js';
import { KV_KEY_SUBS } from './config.js';
import { createJsonResponse, createErrorResponse, getAuthDebugInfo, JSON_BODY_LIMITS, readJsonWithLimit } from './utils.js';
import { authMiddleware, handleLogin, handleLogout, getAuthSessionDiagnostic, getLoginPasswordDiagnostic } from './auth-middleware.js';
import { handleDataRequest, handleTsubsSave, handleSettingsGet, handleSettingsSave, handleSettingsReset, handlePublicProfilesRequest, handlePublicConfig, handleAdminCredentials } from './api-handler.js';
import { handleRuleTemplatesRequest } from './rule-template-handler.js';
import { handleCronTrigger } from './notifications.js';
import {
    handleSubscriptionNodesRequest,
    handlePublicPreviewRequest
} from './subscription-handler.js';
import {
    handleWebdavBackupStatus,
    handleWebdavBackupTest,
    handleManualWebdavBackup,
    handleWebdavBackupList,
    handleWebdavRestore,
    handleBackupExport,
    handleBackupRestore
} from './webdav-backup-handler.js';
import {
    handleDebugSubscriptionRequest,
    handleSystemInfoRequest,
    handleStorageTestRequest,
    handleExportDataRequest,
    handlePreviewContentRequest,
    handleTestNotificationRequest
} from './handlers/debug-handler.js';
import {
    handleNodeCountRequest as handleLegacyNodeCountRequest,
    handleBatchUpdateNodesRequest,
    handleCleanNodesRequest,
    handleHealthCheckRequest
} from './handlers/node-handler.js';
import { handleClientRequest } from './handlers/client-handler.js';
import { handleErrorReportRequest } from './handlers/error-report-handler.js';
import {
    handleGuestbookGet,
    handleGuestbookPost,
    handleGuestbookManageGet,
    handleGuestbookManageAction
} from './handlers/guestbook-handler.js';
import { handleGithubReleaseRequest } from './handlers/github-proxy-handler.js'; // [NEW] Import handler
import { handleParseSubscription } from './parse-subscription-handler.js';
import { safeFetchPublicUrl, validatePublicFetchUrl, redactErrorMessage, redactSensitiveText, redactUrl } from './security-utils.js';
import { normalizeSubconverterBackend } from './subscription/main-handler.js';
import { maybeRunScheduledTasks } from './scheduled-task-runner.js';
import { handleExternalNodesCallbackRequest } from '../services/external-nodes-callback-service.js';
import { handleExternalApiRequest } from './external-api-router.js';
import { handleCloudflareEdgePermissionCheck, handleDeployAddressProbe, handleDeployAgentCommandConfig, handleDeployAgentCommandEvents, handleDeployAgentPoll, handleDeployAgentTransferClaim, handleDeployBootstrap, handleDeployCallback, handleDeployPrepare, handleDeployPush, handleDeployQuickTunnelCallback, handleDeployRunScript, handleDeploySubscription, handleDeploymentDefaultsRequest, handleDeploymentsRequest } from './deployment-handler.js';
import { handleDemoDataRequest } from './demo-data-handler.js';
import { getPlatformCapabilities } from '../services/platform-capabilities.js';
import { advanceStorageMigration, getStorageMigration, getStorageStatus, isStorageWriteLocked, startStorageMigration } from '../services/storage-migration-service.js';
import { exportPortablePackage, importPortablePackage } from '../services/portable-transfer.js';
import { handleCloudflareResources, handleCloudflareUsage } from '../services/cloudflare-usage-service.js';

// 常量定义
const OLD_KV_KEY = 'tsub_data_v1';
const KV_KEY_PROFILES = 'tsub_profiles_v1'; // Ensure this is defined if used
function isAuthDiagnosticsEnabled(env) {
    return String(env?.ENABLE_AUTH_DIAGNOSTICS || '').toLowerCase() === 'true';
}

/**
 * 处理主要的API请求
 * @param {Object} request - HTTP请求对象
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
export async function handleApiRequest(request, env, context = null) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api/, '');

    const writeMethod = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
    const lockExempt = path === '/login' || path === '/logout' || path.startsWith('/storage/migrations');
    if (writeMethod && !lockExempt) {
        const lock = await isStorageWriteLocked(env);
        if (lock) return createJsonResponse({ success: false, error: 'storage_migration_in_progress', retryAfter: 5 }, 503, { 'Retry-After': '5', 'Cache-Control': 'no-store' });
    }

    if (path === '/external-nodes-callback') {
        return handleExternalNodesCallbackRequest(request, env);
    }

    if (path === '/deploy/bootstrap') {
        return handleDeployBootstrap(request, env);
    }

    if (path === '/deploy/edge/quick') return handleDeployQuickTunnelCallback(request, env);

    if (path === '/deploy/run.sh') return handleDeployRunScript(request);
    if (path === '/deploy/prepare') return handleDeployPrepare(request, env);
    if (path.startsWith('/deploy/run/')) return new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } });

    if (path === '/deploy/agent/poll') return handleDeployAgentPoll(request, env);
    if (path === '/deploy/agent/transfer/claim') return handleDeployAgentTransferClaim(request, env);
    const agentConfigMatch = path.match(/^\/deploy\/agent\/commands\/([^/]+)\/config$/);
    if (agentConfigMatch) return handleDeployAgentCommandConfig(request, env, decodeURIComponent(agentConfigMatch[1]));
    const agentEventsMatch = path.match(/^\/deploy\/agent\/commands\/([^/]+)\/events$/);
    if (agentEventsMatch) return handleDeployAgentCommandEvents(request, env, decodeURIComponent(agentEventsMatch[1]));

    const addressProbeMatch = path.match(/^\/deploy\/address\/([^/]+)$/);
    if (addressProbeMatch) return handleDeployAddressProbe(request, env, decodeURIComponent(addressProbeMatch[1]));

    if (path === '/deploy/events' || path === '/deploy/callback') {
        return handleDeployCallback(request, env);
    }

    const syncAddressMatch = path.match(/^\/deploy\/sync-addresses\/([^/]+)$/);
    if (syncAddressMatch) {
      const { handleDeployAddressSync } = await import('./deployment-handler.js');
      return handleDeployAddressSync(request, env, decodeURIComponent(syncAddressMatch[1]));
    }
    const pushMatch = path.match(/^\/deploy\/push\/([^/]+)$/);
    if (pushMatch) return handleDeployPush(request, env, decodeURIComponent(pushMatch[1]));

    const mirrorMatch = path.match(/^\/deploy\/subscriptions\/([^/]+)\/([^/]+)$/);
    if (mirrorMatch) return handleDeploySubscription(request, env, decodeURIComponent(mirrorMatch[1]), decodeURIComponent(mirrorMatch[2]));

    if (path.startsWith('/ext/v1')) {
        return await handleExternalApiRequest(request, env);
    }

    // [新增] 数据存储迁移接口 (KV -> D1)
    if (path === '/migrate_to_d1') {
        if (!await authMiddleware(request, env)) {
            return createJsonResponse({ error: 'Unauthorized' }, 401);
        }
        try {
            if (!env.TSUB_DB) {
                return createJsonResponse({
                    success: false,
                    message: 'D1 数据库未配置，请检查 wrangler.toml 配置'
                }, 400);
            }
            const migrationResult = await DataMigrator.migrateKVToD1(env);
            if (migrationResult.errors.length > 0) {
                return createJsonResponse({
                    success: false,
                    message: '迁移过程中出现错误',
                    details: migrationResult.errors,
                    partialSuccess: migrationResult
                }, 500);
            }
            return createJsonResponse({
                success: true,
                message: '数据已成功迁移到 D1 数据库',
                details: migrationResult
            });

        } catch (error) {
            console.error('[API Error /migrate_to_d1]', redactErrorMessage(error));
            return createErrorResponse(error, 500);
        }
    }

    if (path === '/detect_legacy_d1') {
        if (!await authMiddleware(request, env)) {
            return createJsonResponse({ error: 'Unauthorized' }, 401);
        }
        try {
            const result = await DataMigrator.detectLegacyD1MainRows(env);
            return createJsonResponse({ success: true, data: result });
        } catch (error) {
            console.error('[API Error /detect_legacy_d1]', redactErrorMessage(error));
            return createErrorResponse(error, 500);
        }
    }

    if (path === '/migrate_legacy_d1') {
        if (!await authMiddleware(request, env)) {
            return createJsonResponse({ error: 'Unauthorized' }, 401);
        }
        try {
            const migrationResult = await DataMigrator.migrateLegacyD1MainRows(env);
            if (migrationResult.errors.length > 0) {
                return createJsonResponse({
                    success: false,
                    message: '旧 D1 结构迁移过程中出现错误',
                    details: migrationResult.errors,
                    partialSuccess: migrationResult
                }, 500);
            }
            return createJsonResponse({
                success: true,
                message: '旧 D1 结构已成功迁移为行级存储',
                details: migrationResult
            });
        } catch (error) {
            console.error('[API Error /migrate_legacy_d1]', redactErrorMessage(error));
            return createErrorResponse(error, 500);
        }
    }

    // [新增] 安全的、可重复执行的迁移接口
    if (path === '/migrate') {
        if (!await authMiddleware(request, env)) {
            return createJsonResponse({ error: 'Unauthorized' }, 401);
        }
        try {
            const kv = StorageFactory.resolveKV(env);
            if (!kv) {
                return createJsonResponse({ success: false, message: 'KV 未绑定' }, 400);
            }
            const oldData = await kv.get(OLD_KV_KEY).then(r => r ? JSON.parse(r) : null);
            const newDataRaw = await kv.get(KV_KEY_SUBS);
            const newDataExists = newDataRaw !== null;

            if (newDataExists) {
                return createJsonResponse({ success: true, message: '无需迁移，数据已是最新结构。' }, 200);
            }
            if (!oldData) {
                return createJsonResponse({ success: false, message: '未找到需要迁移的旧数据。' }, 404);
            }

            await kv.put(KV_KEY_SUBS, JSON.stringify(oldData));
            await kv.put(KV_KEY_PROFILES, JSON.stringify([]));
            await kv.put(OLD_KV_KEY + '_migrated_on_' + new Date().toISOString(), JSON.stringify(oldData));
            await kv.delete(OLD_KV_KEY);

            return createJsonResponse({ success: true, message: '数据迁移成功！' }, 200);
        } catch (e) {
            console.error('[API Error /migrate]', redactErrorMessage(e));
            return createErrorResponse(e, 500);
        }
    }

    if (path === '/login') {
        return await handleLogin(request, env);
    }

    if (path === '/public_config' || path === '/config') {
        return await handlePublicConfig(env);
    }

    if (path === '/public/profiles') {
        return await handlePublicProfilesRequest(env);
    }

    if (path === '/public/preview') {
        return await handlePublicPreviewRequest(request, env);
    }

    // 留言板公开接口
    if (path === '/public/guestbook') {
        if (request.method === 'GET') {
            return await handleGuestbookGet(env);
        }
        if (request.method === 'POST') {
            return await handleGuestbookPost(request, env);
        }
        return createErrorResponse('Method Not Allowed', 405);
    }

    // Telegram Push Bot Webhook (公开接口，内部验证)
    if (path === '/telegram/webhook') {
        const { handleTelegramWebhook } = await import('./handlers/telegram-webhook-handler.js');
        return await handleTelegramWebhook(request, env);
    }

    // Error report endpoint (public)
    if (path === '/system/error_report') {
        return await handleErrorReportRequest(request, env);
    }

    // Public GET access for clients
    if (path.startsWith('/clients') && request.method === 'GET') {
        return await handleClientRequest(request, env);
    }

    // Special handling for /data to return 200 OK for unauthenticated requests
    if (path === '/data') {
        if (!await authMiddleware(request, env)) {
            return createJsonResponse({
                authenticated: false,
                message: 'Not logged in'
            });
        }


        return await handleDataRequest(env, context || { env }, request);
    }

    // [New] GitHub Proxy Route (Public)
    if (path === '/github/release') {
        return await handleGithubReleaseRequest(request, env);
    }

    // Logout 无需认证（cookie 过期时也需能正常登出）
    if (path === '/logout') {
        return await handleLogout(request);
    }

    // 认证调试端点（默认关闭，不返回敏感值）
    if (path === '/auth_debug') {
        if (!isAuthDiagnosticsEnabled(env)) {
            return createErrorResponse('Not Found', 404);
        }
        const debugInfo = await getAuthDebugInfo(env);
        const authDiagnostic = await getAuthSessionDiagnostic(request, env);

        return createJsonResponse({
            success: true,
            auth: authDiagnostic,
            runtime: debugInfo
        });
    }

    // 登录密码调试端点（默认关闭，不返回敏感值）
    if (path === '/auth_check') {
        if (!isAuthDiagnosticsEnabled(env)) {
            return createErrorResponse('Not Found', 404);
        }
        if (request.method !== 'POST') {
            return createJsonResponse({ error: 'Method Not Allowed' }, 405);
        }
        const diagnostic = await getLoginPasswordDiagnostic(request, env);
        return createJsonResponse(diagnostic, diagnostic.success ? 200 : 400);
    }

    if (!await authMiddleware(request, env)) {
        return createJsonResponse({ error: 'Unauthorized' }, 401);
    }

    if (path === '/system/capabilities' && request.method === 'GET') {
        return createJsonResponse({ success: true, data: await getPlatformCapabilities(env) }, 200, { 'Cache-Control': 'no-store' });
    }

    if (path === '/storage/status' && request.method === 'GET') {
        return createJsonResponse({ success: true, data: await getStorageStatus(env) }, 200, { 'Cache-Control': 'no-store' });
    }

    if (path === '/storage/cloudflare/resources' && request.method === 'POST') return handleCloudflareResources(request, env);
    if (path === '/storage/cloudflare/usage' && request.method === 'GET') return handleCloudflareUsage(request, env);
    if (path === '/deployment-edge/cloudflare/check') return handleCloudflareEdgePermissionCheck(request, env);

    if (path === '/backup/portable/export' && request.method === 'POST') {
        try {
            const body = await readJsonWithLimit(request, JSON_BODY_LIMITS.small);
            return createJsonResponse({ success: true, data: await exportPortablePackage(env, body?.passphrase) }, 200, { 'Cache-Control': 'no-store' });
        } catch (error) { return createErrorResponse(error.message, error.status || 400); }
    }

    if (path === '/backup/portable/import' && request.method === 'POST') {
        try {
            const body = await readJsonWithLimit(request, JSON_BODY_LIMITS.portable);
            return createJsonResponse({ success: true, data: await importPortablePackage(env, body?.package, body?.passphrase) }, 200, { 'Cache-Control': 'no-store' });
        } catch (error) { return createErrorResponse(error.message, error.status || 400); }
    }

    if (path === '/storage/migrations' && request.method === 'POST') {
        try {
            const body = await request.json();
            return createJsonResponse({ success: true, data: await startStorageMigration(env, String(body?.target || '')) }, 202);
        } catch (error) { return createErrorResponse(error.message, error.status || 400); }
    }

    const storageMigrationMatch = path.match(/^\/storage\/migrations\/([^/]+)(\/advance)?$/);
    if (storageMigrationMatch) {
        try {
            const id = decodeURIComponent(storageMigrationMatch[1]);
            if (storageMigrationMatch[2] && request.method === 'POST') return createJsonResponse({ success: true, data: await advanceStorageMigration(env, id) });
            if (!storageMigrationMatch[2] && request.method === 'GET') {
                const migration = await getStorageMigration(env, id);
                return migration ? createJsonResponse({ success: true, data: migration }) : createErrorResponse('Migration not found', 404);
            }
            return createErrorResponse('Method Not Allowed', 405);
        } catch (error) { return createErrorResponse(error.message, error.status || 400); }
    }

    if (path === '/deployments' || path.startsWith('/deployments/')) {
        return handleDeploymentsRequest(request, env, path);
    }

    if (path === '/deployment-defaults') {
        return handleDeploymentDefaultsRequest(request, env);
    }

    if (path === '/demo-data') {
        return handleDemoDataRequest(request, env);
    }

    // Auth-only route for client management (POST, DELETE, etc.)
    if (path.startsWith('/clients')) {
        return await handleClientRequest(request, env);
    }

    if (path === '/test_notification') {
        if (!await authMiddleware(request, env)) {
            return createJsonResponse({ error: 'Unauthorized' }, 401);
        }
        return await handleTestNotificationRequest(request, env);
    }

    // KV 诊断端点：测试 KV 读写是否正常（需登录）
    if (path === '/kv_test') {
        try {
            const kv = StorageFactory.resolveKV(env);
            if (!kv) {
                // 列出 env 中所有 key 及其类型，帮助诊断绑定情况
                const envKeys = env ? Object.keys(env).map(k => {
                    const v = env[k];
                    const t = typeof v;
                    const isKVLike = v && t === 'object' && typeof v.get === 'function';
                    return `${k}(${t}${isKVLike ? ',KV-like' : ''})`;
                }) : [];
                return createJsonResponse({ success: false, error: 'KV 未绑定', envKeys });
            }
            const testKey = '__kv_test_' + Date.now();
            const testValue = 'test_' + Math.random().toString(36).slice(2);

            // 写入
            let putError = null;
            try {
                await kv.put(testKey, testValue);
            } catch (e) {
                putError = e.message;
            }

            // 读回
            let readBack = null;
            let getError = null;
            try {
                readBack = await kv.get(testKey);
            } catch (e) {
                getError = e.message;
            }

            // 清理
            try { await kv.delete(testKey); } catch (_) {}

            // 读取实际数据键
            let subsRaw = null;
            let subsError = null;
            try {
                subsRaw = await kv.get('tsub_subscriptions_v1');
            } catch (e) {
                subsError = e.message;
            }

            let settingsRaw = null;
            try {
                settingsRaw = await kv.get('worker_settings_v1');
            } catch (_) {}

            return createJsonResponse({
                success: true,
                kvBound: true,
                writeTest: {
                    wrote: testValue,
                    readBack,
                    match: readBack === testValue,
                    putError,
                    getError
                },
                actualData: {
                    subscriptions: subsRaw ? `存在，长度=${subsRaw.length}` : 'null（空）',
                    settings: settingsRaw ? `存在，长度=${settingsRaw.length}` : 'null（空）',
                    subsError
                }
            });
        } catch (e) {
            return createJsonResponse({ success: false, error: 'Storage diagnostic failed', code: 'STORAGE_DIAGNOSTIC_FAILED' });
        }
    }

    switch (path) {
        case '/tsubs':
            return await handleTsubsSave(request, env);

        case '/rule_templates':
            return await handleRuleTemplatesRequest(request, env);

        case '/backup/export':
            return await handleBackupExport(request, env);

        case '/backup/restore':
            return await handleBackupRestore(request, env);

        case '/backup/webdav/status':
            return await handleWebdavBackupStatus(env);

        case '/backup/webdav/test':
            return await handleWebdavBackupTest(request, env);

        case '/backup/webdav/run':
            return await handleManualWebdavBackup(request, env);

        case '/backup/webdav/list':
            return await handleWebdavBackupList(request, env);

        case '/backup/webdav/restore':
            return await handleWebdavRestore(request, env);

        case '/node_count':
            return await handleLegacyNodeCountRequest(request, env);

        case '/nodes/health':
            return await handleHealthCheckRequest(request, env);

        case '/nodes/clean':
            return await handleCleanNodesRequest(request, env);

        case '/fetch_external_url':
            return await handleExternalFetchRequest(request, env);

        case '/batch_update_nodes':
            return await handleBatchUpdateNodesRequest(request, env);

        case '/subscription_nodes':
            return await handleSubscriptionNodesRequest(request, env);

        case '/debug_subscription':
            return await handleDebugSubscriptionRequest(request, env);

        case '/system/info':
            return await handleSystemInfoRequest(request, env);

        case '/system/storage_test':
            return await handleStorageTestRequest(request, env);

        case '/system/export':
            return await handleExportDataRequest(request, env);

        case '/preview/content':
            return await handlePreviewContentRequest(request, env);

        case '/parse_subscription':
            return await handleParseSubscription(request, env);

        case '/subconverter/test':
            return await handleSubconverterTestRequest(request, env);

        case '/logs':
            if (request.method === 'GET') {
                const { LogService } = await import('../services/log-service.js');
                const logs = await LogService.getLogs(env);
                return createJsonResponse({ success: true, data: logs }, 200, {
                    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate'
                });
            }
            if (request.method === 'DELETE') {
                const { LogService } = await import('../services/log-service.js');
                await LogService.clearLogs(env);
                return createJsonResponse({ success: true });
            }
            return createErrorResponse('Method Not Allowed', 405);

        case '/settings':
            if (request.method === 'GET') {
                return await handleSettingsGet(env, request);
            }
            if (request.method === 'POST') {
                return await handleSettingsSave(request, env);
            }
            return createJsonResponse('Method Not Allowed', 405);

        case '/settings/credentials':
            return await handleAdminCredentials(request, env, 'credentials');

        case '/settings/credentials/reset':
            return await handleAdminCredentials(request, env, 'reset');

        case '/settings/reset':
            if (request.method === 'POST') {
                return await handleSettingsReset(env);
            }
            return createErrorResponse('Method Not Allowed', 405);

        case '/guestbook/manage':
            if (request.method === 'GET') {
                return await handleGuestbookManageGet(env);
            }
            if (request.method === 'POST') {
                return await handleGuestbookManageAction(request, env);
            }
            return createErrorResponse('Method Not Allowed', 405);

        case '/cron/status':
            if (!await authMiddleware(request, env)) {
                return createJsonResponse({ error: 'Unauthorized' }, 401);
            }
            return await handleCronStatusRequest(env);

        case '/cron/trigger':
            if (!await authMiddleware(request, env)) {
                return createJsonResponse({ error: 'Unauthorized' }, 401);
            }
            return await handleCronTriggerRequest(env);

        default:
            return createErrorResponse('API route not found', 404);
    }
}

export async function handleSubconverterTestRequest(request, env) {
    if (request.method !== 'POST') {
        return createErrorResponse('Method Not Allowed', 405);
    }

    let requestData;
    try {
        requestData = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
    } catch (e) {
        return createErrorResponse(e.status === 413 ? e.message : 'Invalid JSON format', e.status || 400);
    }

    const { backend, target = 'clash', timeout = 15000 } = requestData || {};
    let endpoint;
    try {
        endpoint = normalizeSubconverterBackend(backend);
    } catch (error) {
        return createJsonResponse({
            success: false,
            error: '转换后端地址无效，请填写域名或 http(s) URL。',
            details: error.message
        }, 400);
    }

    const safeTarget = /^[a-z0-9_-]{2,32}$/i.test(String(target || '')) ? String(target).toLowerCase() : 'clash';
    const controller = new AbortController();
    const normalizedTimeout = Math.min(Math.max(Number(timeout) || 15000, 3000), 30000);
    const timeoutId = setTimeout(() => controller.abort(), normalizedTimeout);

    try {
        // 使用公开测试节点内容直接传给后端，避免探测时依赖用户订阅链接或 TSub 回调 URL。
        endpoint.searchParams.set('target', safeTarget);
        endpoint.searchParams.set('url', 'trojan://password@example.com:443?allowInsecure=1&sni=example.com#TSub-Test-Node');
        endpoint.searchParams.set('insert', 'false');
        endpoint.searchParams.set('emoji', 'false');
        endpoint.searchParams.set('list', 'false');
        endpoint.searchParams.set('udp', 'true');
        endpoint.searchParams.set('tfo', 'false');
        endpoint.searchParams.set('scv', 'true');
        endpoint.searchParams.set('sort', 'false');

        const startedAt = Date.now();
        const response = await fetch(new Request(endpoint.toString(), {
            method: 'GET',
            headers: {
                'User-Agent': 'TSub/Backend-Test',
                'Accept': '*/*',
                'Cache-Control': 'no-cache'
            },
            signal: controller.signal
        }));
        const elapsedMs = Date.now() - startedAt;
        clearTimeout(timeoutId);

        const text = await response.text();
        const sample = redactSensitiveText(text).slice(0, 200);
        const hasUsableOutput = response.ok && /TSub-Test-Node|proxies:|proxy-groups:|trojan/i.test(text);

        return createJsonResponse({
            success: hasUsableOutput,
            available: hasUsableOutput,
            status: response.status,
            statusText: response.statusText,
            endpoint: `${endpoint.origin}${endpoint.pathname}`,
            elapsedMs,
            sample,
            message: hasUsableOutput
                ? `第三方转换后端可用，响应 ${response.status}，耗时 ${elapsedMs}ms。`
                : `后端已响应但未返回有效转换结果（HTTP ${response.status}）。`
        }, response.ok ? 200 : 502);
    } catch (error) {
        clearTimeout(timeoutId);
        const isTimeout = error.name === 'AbortError';
        console.error('[Subconverter Test] Error:', {
            backend: endpoint ? `${endpoint.origin}${endpoint.pathname}` : '[invalid]',
            error: redactErrorMessage(error),
            type: isTimeout ? 'timeout' : 'network'
        });
        return createJsonResponse({
            success: false,
            available: false,
            endpoint: endpoint ? `${endpoint.origin}${endpoint.pathname}` : null,
            error: isTimeout ? `测试超时（${normalizedTimeout}ms）` : '无法连接转换后端，请稍后重试',
            errorType: isTimeout ? 'timeout' : 'network'
        }, 502);
    }
}

/**
 * 处理外部URL获取请求
 * @param {Object} request - HTTP请求对象
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
export async function handleExternalFetchRequest(request, env) {
    if (request.method !== 'POST') {
        return createErrorResponse('Method Not Allowed', 405);
    }

    let requestData;
    try {
        requestData = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
    } catch (e) {
        return createErrorResponse(e.status === 413 ? e.message : 'Invalid JSON format', e.status || 400);
    }

    const { url: externalUrl, timeout = 15000 } = requestData;

    if (!externalUrl || typeof externalUrl !== 'string') {
        return createErrorResponse('Invalid or missing URL parameter. Must be a valid HTTP/HTTPS URL.', 400);
    }

    // 检查URL长度限制
    if (externalUrl.length > 2048) {
        return createErrorResponse('URL too long (max 2048 characters)', 400);
    }

    const urlValidation = validatePublicFetchUrl(externalUrl);
    if (!urlValidation.ok) {
        return createErrorResponse(urlValidation.error, 400);
    }

    try {
        // 创建带超时的请求
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeout);

        const response = await safeFetchPublicUrl(urlValidation.url.toString(), {
            method: 'GET',
            headers: {
                'User-Agent': 'v2rayN/7.23',
                'Accept': '*/*',
                'Cache-Control': 'no-cache'
            },
            signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
            const errorText = await response.text();
            console.error('[External Fetch] Upstream request failed:', {
                status: response.status,
                bodyLength: errorText.length,
                errorType: 'upstream_http_error'
            });

            return createJsonResponse({
                error: `Failed to fetch external URL: HTTP ${response.status}`,
                code: 'UPSTREAM_HTTP_ERROR',
                status: response.status,
                statusText: 'Upstream request failed'
            }, response.status);
        }

        // 检查内容类型和大小
        const contentLength = response.headers.get('content-length');
        if (contentLength && parseInt(contentLength) > 10 * 1024 * 1024) { // 10MB limit
            return createErrorResponse('Content too large (max 10MB limit)', 413);
        }

        const contentType = response.headers.get('content-type') || '';

        // 读取响应体并生成 Base64 兜底内容
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > 10 * 1024 * 1024) { // 10MB limit
            return createErrorResponse('Response content too large (max 10MB limit)', 413);
        }

        const content = new TextDecoder('utf-8').decode(buffer);
        const contentBase64 = encodeArrayBufferToBase64(buffer);


        // 返回包含原文与 Base64 的结果
        return new Response(JSON.stringify({
            content,
            contentBase64,
            contentType,
            size: buffer.byteLength,
            url: redactUrl(externalUrl),
            success: true
        }), {
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate'
            }
        });

    } catch (error) {
        let errorMessage = 'Unknown error occurred';
        let errorDetails = {};

        if (error.name === 'AbortError') {
            errorMessage = `Request timeout after ${timeout}ms`;
            errorDetails = { type: 'timeout', timeout };
        } else if (error.message.includes('network') || error.message.includes('fetch')) {
            errorMessage = 'Network error - unable to reach the server';
            errorDetails = { type: 'network' };
        } else if (error.message.includes('DNS')) {
            errorMessage = 'DNS resolution failed';
            errorDetails = { type: 'dns' };
        } else {
            errorMessage = 'Request failed';
            errorDetails = { type: 'unknown' };
        }

        console.error(`[External Fetch] Error:`, {
            url: redactUrl(externalUrl),
            error: redactErrorMessage(error),
            errorType: errorDetails.type
        });

        return createJsonResponse({ success: false, error: errorMessage, code: 'EXTERNAL_FETCH_FAILED', errorType: errorDetails.type, requestId: crypto.randomUUID() }, 500);
    }
}

/**
 * ArrayBuffer -> Base64 ??
 */
function encodeArrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';

    for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode(...chunk);
    }

    return btoa(binary);
}

/**
 * 处理 Cron 状态查询请求
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
async function handleCronStatusRequest(env) {
    try {
        // 检查是否启用Cron功能
        const enableCron = env.ENABLE_CRON !== 'false';

        // 获取Cron配置
        const cronType = env.CRON_TYPE || 'hourly-subscription-sync';
        const maxSyncCount = parseInt(env.CRON_MAX_SYNC_COUNT) || 50;
        const syncTimeout = parseInt(env.CRON_SYNC_TIMEOUT) || 30000;
        const enableParallel = env.CRON_ENABLE_PARALLEL !== 'false';

        // 获取最近的Cron执行状态（如果有的话）
        let lastExecution = null;
        try {
            const kv = await StorageFactory.getActiveAdapter(env);
            if (kv) {
                const statusData = await kv.get('cron_last_execution');
                if (statusData) {
                    lastExecution = typeof statusData === 'string' ? JSON.parse(statusData) : statusData;
                    if (lastExecution?.expiresAt && Number(lastExecution.expiresAt) <= Date.now()) lastExecution = null;
                }
            }
        } catch (error) {
            console.warn('[Cron Status] Failed to fetch last execution:', redactErrorMessage(error));
        }

        const statusData = {
            enabled: enableCron,
            config: {
                type: cronType,
                maxSyncCount,
                syncTimeout,
                enableParallel
            },
            totalSubscriptions: lastExecution?.result?.totalSubscriptions || 0,
            successfulSyncs: lastExecution?.result?.successfulSyncs || 0,
            failedSyncs: lastExecution?.result?.failedSyncs || 0,
            lastSync: lastExecution?.timestamp || null,
            details: lastExecution?.result?.details || [],
            lastExecution,
            timestamp: new Date().toISOString()
        };

        return createJsonResponse(statusData);

    } catch (error) {
        console.error('[Cron Status Error]', redactErrorMessage(error));
        return createErrorResponse(error, 500);
    }
}

/**
 * 处理 Cron 手动触发请求
 * @param {Object} env - Cloudflare环境对象
 * @returns {Promise<Response>} HTTP响应
 */
async function handleCronTriggerRequest(env) {
    try {
        // 检查是否启用Cron功能
        const enableCron = env.ENABLE_CRON !== 'false';
        if (!enableCron) {
            return createJsonResponse({
                success: false,
                error: 'Cron functionality is disabled'
            }, 400);
        }

        const cronType = env.CRON_TYPE || 'hourly-subscription-sync';
        const cronResponse = await handleCronTrigger(env);
        const cronResult = await cronResponse.json();
        if (!cronResponse.ok || cronResult?.success === false) {
            return createErrorResponse('Cron execution failed', 502);
        }
        const result = cronResult.summary || {};

        // 保存执行状态
        try {
            const kv = await StorageFactory.getActiveAdapter(env);
            if (kv) {
                const now = Date.now();
                const executionStatus = {
                    type: 'manual_trigger',
                    cronType,
                    timestamp: new Date(now).toISOString(),
                    expiresAt: now + 86400 * 1000,
                    result: {
                        totalSubscriptions: result.total || 0,
                        successfulSyncs: result.updated || 0,
                        failedSyncs: result.failed || 0
                    }
                };
                await kv.put('cron_last_execution', executionStatus);
            }
        } catch (error) {
            console.warn('[Cron Trigger] Failed to save execution status:', redactErrorMessage(error));
        }

        const scheduledTasks = await maybeRunScheduledTasks({ env }, {
            source: 'external-cron',
            forceCheck: true,
            awaitRun: true
        }).catch(() => ({ success: false, error: 'Scheduled task failed' }));

        return createJsonResponse({
            success: true,
            message: 'Cron triggered successfully',
            result,
            scheduledTasks,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        console.error('[Cron Trigger Error]', redactErrorMessage(error));
        return createErrorResponse(error, 500);
    }
}
