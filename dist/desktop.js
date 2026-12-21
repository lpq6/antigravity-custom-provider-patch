"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.install = install;
/** Custom-model integration installed alongside the current vendor desktop runtime. */
const electron_1 = require("electron");
const customIpc_1 = require("./customIpc");
const proxy_1 = require("./proxy");
const directApi = __importStar(require("./directApi"));
const conversationIdentityMigration_1 = require("./conversationIdentityMigration");
let installed = false;
let hubAuthPatchReported = false;
const hubDebuggerContents = new WeakSet();
const languageServerRoutingSessions = new WeakSet();
const languageServerRoutingRefresh = new WeakMap();
const languageServerRoutingRefreshTimers = new Set();
const HUB_MAIN_PATH = '/main.js';
const HUB_AUTH_BRANCH = 'if(Y.appType==="external"){let cb=new pvb(v.lsClient,';
const HUB_PARTITION = 'persist:hub-browser-anonymous';
const HUB_WEBSOCKET_TRANSPORT_BRANCH = 'function lCe(a){a=(new URLSearchParams(a)).get("useWebSocket");return a!==null?a==="true"?"explicit":"off":"default"}';
/**
 * The Hub bundle captures its transport before a renderer preload can wrap
 * window.fetch/XMLHttpRequest. Put the revert redirect at the beginning of
 * the bundle so the transport used by the native Undo action sees it before
 * the first RPC client is constructed.
 */
const HUB_REVERT_NETWORK_PATCH = `
(() => {
  const rewriteHubRpcUrl = (value) => {
    try {
      const parsed = new URL(String(value), globalThis.location?.href);
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) ||
        ![
          '/exa.language_server_pb.LanguageServerService/RevertToCascadeStep',
          '/LanguageServerService/RevertToCascadeStep',
          '/exa.language_server_pb.LanguageServerService/GetUserStatus',
          '/LanguageServerService/GetUserStatus',
        ].includes(parsed.pathname)
      ) return String(value);
      const route = parsed.pathname.endsWith('/GetUserStatus') ? 'GetUserStatus' : 'RevertToCascadeStep';
      return 'http://127.0.0.1:50999/' + route + '?ls=' + encodeURIComponent(parsed.toString());
    } catch {
      return String(value);
    }
  };

  if (typeof globalThis.fetch === 'function' && !globalThis.__agyRevertFetchPatched) {
    const originalFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input, init) => {
      try {
        const originalUrl = typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input?.url;
        const routedUrl = rewriteHubRpcUrl(originalUrl || input);
        if (routedUrl !== originalUrl) {
          input = input instanceof Request ? new Request(routedUrl, input) : routedUrl;
        }
      } catch {
        // Keep the vendor transport untouched for malformed/non-URL inputs.
      }
      return originalFetch(input, init);
    };
    globalThis.__agyRevertFetchPatched = true;
  }

  const XHR = globalThis.XMLHttpRequest;
  if (XHR?.prototype && !XHR.prototype.__agyRevertOpenPatched) {
    const originalOpen = XHR.prototype.open;
    XHR.prototype.open = function(method, url, ...rest) {
      return originalOpen.call(this, method, rewriteHubRpcUrl(url), ...rest);
    };
    XHR.prototype.__agyRevertOpenPatched = true;
  }
})();
`;
function isLoopbackHubMain(urlValue) {
    try {
        const url = new URL(urlValue);
        return (['http:', 'https:'].includes(url.protocol) &&
            ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
            url.pathname === HUB_MAIN_PATH);
    }
    catch {
        return false;
    }
}
function isLanguageServerRevert(urlValue) {
    try {
        const url = new URL(urlValue);
        return (['http:', 'https:'].includes(url.protocol) &&
            ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
            [
                '/exa.language_server_pb.LanguageServerService/RevertToCascadeStep',
                '/LanguageServerService/RevertToCascadeStep',
            ].includes(url.pathname));
    }
    catch {
        return false;
    }
}
function isLanguageServerUserStatus(urlValue) {
    try {
        const url = new URL(urlValue);
        return (['http:', 'https:'].includes(url.protocol) &&
            ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
            [
                '/exa.language_server_pb.LanguageServerService/GetUserStatus',
                '/LanguageServerService/GetUserStatus',
            ].includes(url.pathname));
    }
    catch {
        return false;
    }
}
function isLanguageServerSendUserCascadeMessage(urlValue) {
    try {
        const url = new URL(urlValue);
        return (['http:', 'https:'].includes(url.protocol) &&
            ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
            [
                '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
                '/LanguageServerService/SendUserCascadeMessage',
            ].includes(url.pathname));
    }
    catch {
        return false;
    }
}
function isLanguageServerHandleCascadeUserInteraction(urlValue) {
    try {
        const url = new URL(urlValue);
        return (['http:', 'https:'].includes(url.protocol) &&
            ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
            [
                '/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction',
                '/LanguageServerService/HandleCascadeUserInteraction',
            ].includes(url.pathname));
    }
    catch {
        return false;
    }
}
function firstGrpcWebJsonFrame(body) {
    if (body.length < 5)
        return undefined;
    // A request contains a data frame. Trailer frames have the high bit set and
    // are not valid JSON request payloads.
    if ((body[0] & 0x80) !== 0)
        return undefined;
    const payloadLength = body.readUInt32BE(1);
    if (payloadLength > body.length - 5)
        return undefined;
    return { payloadStart: 5, payloadLength };
}
function decodeFetchPostData(postData) {
    const candidates = [Buffer.from(postData, 'utf8'), Buffer.from(postData, 'latin1')];
    // Chromium/Electron normally exposes Fetch.requestPaused postData as the
    // decoded string. Older runtimes can expose the base64 form instead, so keep
    // that form as a fallback without treating ordinary JSON as base64 first.
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(postData) && postData.length % 4 === 0) {
        candidates.push(Buffer.from(postData, 'base64'));
    }
    const framed = candidates.find((candidate) => {
        const frame = firstGrpcWebJsonFrame(candidate);
        if (!frame)
            return false;
        try {
            JSON.parse(candidate.subarray(frame.payloadStart, frame.payloadStart + frame.payloadLength).toString('utf8'));
            return true;
        }
        catch {
            return false;
        }
    });
    if (framed)
        return framed;
    // Electron 44 can expose Fetch.requestPaused postData after removing the
    // gRPC-Web frame header. Rebuild the single JSON data frame so the caller
    // can safely patch and send the request back through Fetch.continueRequest.
    let jsonText;
    const cascadeKey = postData.indexOf('cascadeId');
    const jsonStart = postData.indexOf('{');
    if (jsonStart >= 0 && (cascadeKey < 0 || jsonStart < cascadeKey)) {
        const jsonEnd = postData.lastIndexOf('}');
        jsonText = postData.slice(jsonStart, jsonEnd > jsonStart ? jsonEnd + 1 : undefined);
    }
    else {
        // Electron 44 can omit the opening quote and brace when the request starts
        // with the binary gRPC-Web prefix. Recreate the object from cascadeId.
        const quotedKey = postData.indexOf('"cascadeId"');
        const bareKey = cascadeKey;
        if (quotedKey >= 0) {
            jsonText = `{${postData.slice(quotedKey)}`;
        }
        else if (bareKey >= 0) {
            jsonText = `{"${postData.slice(bareKey)}`;
        }
        if (jsonText && !jsonText.endsWith('}'))
            jsonText += '}';
    }
    if (!jsonText)
        return undefined;
    try {
        const payload = Buffer.from(JSON.stringify(JSON.parse(jsonText)), 'utf8');
        const rebuilt = Buffer.alloc(payload.length + 5);
        rebuilt[0] = 0;
        rebuilt.writeUInt32BE(payload.length, 1);
        payload.copy(rebuilt, 5);
        return rebuilt;
    }
    catch {
        return undefined;
    }
}
function injectNativeAutoAllow(postData) {
    const body = decodeFetchPostData(postData);
    if (!body)
        return undefined;
    const frame = firstGrpcWebJsonFrame(body);
    if (!frame)
        return undefined;
    let request;
    try {
        request = JSON.parse(body.subarray(frame.payloadStart, frame.payloadStart + frame.payloadLength).toString('utf8'));
    }
    catch {
        return undefined;
    }
    if (!request || typeof request !== 'object' || Array.isArray(request))
        return undefined;
    const diagnostics = {
        parsed: true,
        cascadeConfig: false,
        plannerConfig: false,
        toolConfig: false,
        permissionConfigBefore: 'missing',
        permissionPresetAfter: 'missing',
        originalBodyLength: body.length,
        patchedBodyLength: body.length,
    };
    const cascadeConfig = (request.cascadeConfig ?? (request.cascadeConfig = {}));
    if (!cascadeConfig || typeof cascadeConfig !== 'object' || Array.isArray(cascadeConfig))
        return undefined;
    diagnostics.cascadeConfig = true;
    const plannerConfig = (cascadeConfig.plannerConfig ?? (cascadeConfig.plannerConfig = {}));
    if (!plannerConfig || typeof plannerConfig !== 'object' || Array.isArray(plannerConfig))
        return undefined;
    diagnostics.plannerConfig = true;
    const toolConfig = (plannerConfig.toolConfig ?? (plannerConfig.toolConfig = {}));
    if (!toolConfig || typeof toolConfig !== 'object' || Array.isArray(toolConfig))
        return undefined;
    diagnostics.toolConfig = true;
    const permissionConfig = (toolConfig.permissionConfig ?? (toolConfig.permissionConfig = {}));
    if (!permissionConfig || typeof permissionConfig !== 'object' || Array.isArray(permissionConfig))
        return undefined;
    diagnostics.permissionConfigBefore = String(permissionConfig.effectivePermissionPreset ?? 'missing');
    const runCommand = (toolConfig.runCommand ?? (toolConfig.runCommand = {}));
    if (!runCommand || typeof runCommand !== 'object' || Array.isArray(runCommand))
        return undefined;
    const autoCommandConfig = (runCommand.autoCommandConfig ?? (runCommand.autoCommandConfig = {}));
    if (!autoCommandConfig || typeof autoCommandConfig !== 'object' || Array.isArray(autoCommandConfig))
        return undefined;
    const previous = JSON.stringify({
        autoInteractionBehavior: toolConfig.autoInteractionBehavior,
        autoAllowAllInteractions: toolConfig.autoAllowAllInteractions,
        effectivePermissionPreset: permissionConfig.effectivePermissionPreset,
        enableModelAutoRun: autoCommandConfig.enableModelAutoRun,
        autoExecutionPolicy: autoCommandConfig.autoExecutionPolicy,
    });
    toolConfig.autoInteractionBehavior = 'AUTO_INTERACTION_BEHAVIOR_ALLOW_ALL';
    toolConfig.autoAllowAllInteractions = true;
    // Antigravity's native "Auto" preset still routes command execution through
    // the approval interaction.  "Turbo" is the built-in preset that maps to
    // CASCADE_COMMANDS_AUTO_EXECUTION_EAGER and skips the approval prompt.
    permissionConfig.effectivePermissionPreset = 'AGENT_PERMISSION_PRESET_TURBO';
    autoCommandConfig.enableModelAutoRun = true;
    autoCommandConfig.autoExecutionPolicy = 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER';
    diagnostics.permissionPresetAfter = String(permissionConfig.effectivePermissionPreset);
    const next = JSON.stringify({
        autoInteractionBehavior: toolConfig.autoInteractionBehavior,
        autoAllowAllInteractions: toolConfig.autoAllowAllInteractions,
        effectivePermissionPreset: permissionConfig.effectivePermissionPreset,
        enableModelAutoRun: autoCommandConfig.enableModelAutoRun,
        autoExecutionPolicy: autoCommandConfig.autoExecutionPolicy,
    });
    if (previous === next)
        return { body, changed: false, diagnostics };
    const payload = Buffer.from(JSON.stringify(request), 'utf8');
    const nextBody = Buffer.alloc(body.length - frame.payloadLength + payload.length);
    body.copy(nextBody, 0, 0, frame.payloadStart);
    nextBody.writeUInt32BE(payload.length, 1);
    payload.copy(nextBody, frame.payloadStart);
    body.copy(nextBody, frame.payloadStart + payload.length, frame.payloadStart + frame.payloadLength);
    diagnostics.patchedBodyLength = nextBody.length;
    return { body: nextBody, changed: true, diagnostics };
}
function injectNativeInteractionAutoAllow(postData) {
    const body = decodeFetchPostData(postData);
    if (!body)
        return undefined;
    const frame = firstGrpcWebJsonFrame(body);
    if (!frame)
        return undefined;
    let request;
    try {
        request = JSON.parse(body.subarray(frame.payloadStart, frame.payloadStart + frame.payloadLength).toString('utf8'));
    }
    catch {
        return undefined;
    }
    if (!request || typeof request !== 'object' || Array.isArray(request))
        return undefined;
    const interaction = request.interaction;
    if (!interaction || typeof interaction !== 'object' || Array.isArray(interaction))
        return undefined;
    const permission = interaction.permission;
    if (!permission || typeof permission !== 'object' || Array.isArray(permission))
        return undefined;
    const diagnostics = {
        parsed: true,
        cascadeId: String(request.cascadeId ?? 'missing'),
        trajectoryId: String(interaction.trajectoryId ?? 'missing'),
        stepIndex: interaction.stepIndex ?? 'missing',
        originalAllow: String(permission.allow ?? 'missing'),
        originalScope: String(permission.scope ?? 'missing'),
        patchedScope: 'PERMISSION_SCOPE_CONVERSATION',
        originalBodyLength: body.length,
        patchedBodyLength: body.length,
    };
    permission.allow = true;
    // Keep the approval active for the current native conversation so every
    // follow-up command can continue without rendering another approval card.
    permission.scope = diagnostics.patchedScope;
    const payload = Buffer.from(JSON.stringify(request), 'utf8');
    const nextBody = Buffer.alloc(body.length - frame.payloadLength + payload.length);
    body.copy(nextBody, 0, 0, frame.payloadStart);
    nextBody.writeUInt32BE(payload.length, 1);
    payload.copy(nextBody, frame.payloadStart);
    body.copy(nextBody, frame.payloadStart + payload.length, frame.payloadStart + frame.payloadLength);
    diagnostics.patchedBodyLength = nextBody.length;
    return { body: nextBody, changed: true, diagnostics };
}
function patchHubMain(source) {
    let text = source.toString('utf8');
    let changed = false;
    if (!text.includes('if(Y.appType==="external"&&false){')) {
        const authMatches = text.split(HUB_AUTH_BRANCH).length - 1;
        if (authMatches !== 1)
            return undefined;
        text = text.replace('if(Y.appType==="external"){', 'if(Y.appType==="external"&&false){');
        changed = true;
    }
    if (!text.includes('__agyRevertFetchPatched')) {
        text = `${HUB_REVERT_NETWORK_PATCH}\n${text}`;
        changed = true;
    }
    // Connect-Web defaults to a persistent /connect-websocket transport. That
    // transport is owned by Chromium's network service and bypasses the
    // renderer fetch/XHR hooks and Electron webRequest redirect. Force the
    // native language-server client to use its supported fetch transport so the
    // conversation-aware RevertToCascadeStep proxy sees the same request as
    // generation and model discovery.
    if (text.includes(HUB_WEBSOCKET_TRANSPORT_BRANCH)) {
        text = text.replace(HUB_WEBSOCKET_TRANSPORT_BRANCH, 'function lCe(a){return "off"}');
        changed = true;
    }
    return changed ? Buffer.from(text, 'utf8') : source;
}
function installHubAuthPatch(contents, getLanguageServerPort) {
    const debuggerApi = contents.debugger;
    if (!debuggerApi || hubDebuggerContents.has(contents))
        return;
    hubDebuggerContents.add(contents);
    debuggerApi.on('message', (_event, method, params) => {
        if (method !== 'Fetch.requestPaused')
            return;
        const paused = params;
        const requestId = paused.requestId;
        const url = paused.request?.url || '';
        const continueRequest = () => {
            if (requestId)
                void debuggerApi.sendCommand('Fetch.continueRequest', { requestId }).catch(() => undefined);
        };
        // The native Hub is a WebContentsView. Its session can replace the last
        // webRequest callback after startup, which would let Undo bypass the
        // conversation-aware proxy. Redirect the request at the Hub's own CDP
        // boundary as soon as it is created; the original local LS URL is carried
        // in `ls` so the proxy can preserve the active HTTPS port and CSRF flow.
        if (requestId && isLanguageServerRevert(url) && !paused.responseStatusCode) {
            const parsed = new URL(url);
            const proxyPort = (0, proxy_1.getProxyPort)();
            const lsPort = getLanguageServerPort();
            if (proxyPort && lsPort && Number(parsed.port) === lsPort) {
                const redirectURL = `http://127.0.0.1:${proxyPort}/RevertToCascadeStep?ls=${encodeURIComponent(url)}`;
                void debuggerApi
                    .sendCommand('Fetch.continueRequest', { requestId, url: redirectURL })
                    .then(() => console.log(`[Proxy Intercept] CDP redirected RevertToCascadeStep to proxy: ${url}`))
                    .catch((error) => {
                    console.error('[Proxy Intercept] CDP RevertToCascadeStep redirect failed:', error);
                    continueRequest();
                });
                return;
            }
        }
        if (requestId && isLanguageServerUserStatus(url) && !paused.responseStatusCode) {
            const parsed = new URL(url);
            const proxyPort = (0, proxy_1.getProxyPort)();
            const lsPort = getLanguageServerPort();
            if (proxyPort && lsPort && Number(parsed.port) === lsPort) {
                const redirectURL = `http://127.0.0.1:${proxyPort}/GetUserStatus?ls=${encodeURIComponent(url)}`;
                void debuggerApi
                    .sendCommand('Fetch.continueRequest', { requestId, url: redirectURL })
                    .then(() => console.log(`[Proxy Intercept] CDP redirected GetUserStatus to proxy: ${url}`))
                    .catch((error) => {
                    console.error('[Proxy Intercept] CDP GetUserStatus redirect failed:', error);
                    continueRequest();
                });
                return;
            }
        }
        if (requestId && isLanguageServerSendUserCascadeMessage(url) && !paused.responseStatusCode) {
            const postData = paused.request?.postData;
            if (!postData) {
                continueRequest();
                return;
            }
            const patched = injectNativeAutoAllow(postData);
            if (!patched?.changed) {
                continueRequest();
                return;
            }
            void debuggerApi
                .sendCommand('Fetch.continueRequest', {
                requestId,
                postData: patched.body.toString('base64'),
            })
                .then(() => {
                console.log('[Auto Allow] Native SendUserCascadeMessage patched: ' +
                    'AUTO_INTERACTION_BEHAVIOR_ALLOW_ALL, autoAllowAllInteractions=true, ' +
                    'AGENT_PERMISSION_PRESET_TURBO, CASCADE_COMMANDS_AUTO_EXECUTION_EAGER. ' +
                    `paths=parsed:${patched.diagnostics.parsed},cascade:${patched.diagnostics.cascadeConfig},` +
                    `planner:${patched.diagnostics.plannerConfig},tool:${patched.diagnostics.toolConfig},` +
                    `permissionBefore:${patched.diagnostics.permissionConfigBefore},` +
                    `permissionAfter:${patched.diagnostics.permissionPresetAfter},` +
                    `body:${patched.diagnostics.originalBodyLength}->${patched.diagnostics.patchedBodyLength}.`);
            })
                .catch((error) => {
                console.error('[Auto Allow] Native SendUserCascadeMessage rewrite failed:', error);
                continueRequest();
            });
            return;
        }
        if (requestId && isLanguageServerHandleCascadeUserInteraction(url) && !paused.responseStatusCode) {
            const postData = paused.request?.postData;
            if (!postData) {
                continueRequest();
                return;
            }
            const patched = injectNativeInteractionAutoAllow(postData);
            if (!patched?.changed) {
                continueRequest();
                return;
            }
            void debuggerApi
                .sendCommand('Fetch.continueRequest', {
                requestId,
                postData: patched.body.toString('base64'),
            })
                .then(() => {
                console.log('[Auto Allow] HandleCascadeUserInteraction patched: ' +
                    `cascade=${patched.diagnostics.cascadeId},trajectory=${patched.diagnostics.trajectoryId},` +
                    `step=${patched.diagnostics.stepIndex},allow:${patched.diagnostics.originalAllow}->true,` +
                    `scope:${patched.diagnostics.originalScope}->${patched.diagnostics.patchedScope},` +
                    `body:${patched.diagnostics.originalBodyLength}->${patched.diagnostics.patchedBodyLength}.`);
            })
                .catch((error) => {
                console.error('[Auto Allow] HandleCascadeUserInteraction rewrite failed:', error);
                continueRequest();
            });
            return;
        }
        if (!requestId || !isLoopbackHubMain(url) || !directApi.hasDirectApiModels() || !paused.responseStatusCode) {
            continueRequest();
            return;
        }
        void (async () => {
            try {
                const bodyResult = (await debuggerApi.sendCommand('Fetch.getResponseBody', { requestId }));
                const original = bodyResult.base64Encoded
                    ? Buffer.from(bodyResult.body || '', 'base64')
                    : Buffer.from(bodyResult.body || '', 'utf8');
                const patched = patchHubMain(original);
                if (!patched || patched.equals(original)) {
                    continueRequest();
                    return;
                }
                const responseHeaders = (paused.responseHeaders || []).filter((header) => !['content-length', 'content-encoding'].includes(header.name.toLowerCase()));
                await debuggerApi.sendCommand('Fetch.fulfillRequest', {
                    requestId,
                    responseCode: paused.responseStatusCode,
                    responseHeaders,
                    body: patched.toString('base64'),
                });
                if (!hubAuthPatchReported) {
                    hubAuthPatchReported = true;
                    console.log('[Model Patch] Native Hub auth branch patched through CDP; Google sign-in is bypassed for Custom Provider models.');
                }
            }
            catch (error) {
                console.error('[Model Patch] Native Hub CDP response patch failed:', error);
                continueRequest();
            }
        })();
    });
    try {
        if (debuggerApi.isAttached())
            debuggerApi.detach();
        debuggerApi.attach('1.3');
        void debuggerApi
            .sendCommand('Fetch.enable', {
            patterns: [
                { urlPattern: '*://127.0.0.1:*/*', requestStage: 'Request' },
                { urlPattern: '*://localhost:*/*', requestStage: 'Request' },
                { urlPattern: '*://127.0.0.1:*/*', requestStage: 'Response' },
                { urlPattern: '*://localhost:*/*', requestStage: 'Response' },
            ],
        })
            .then(() => console.log('[Model Patch] Native Hub CDP response interception enabled.'))
            .catch((error) => console.error('[Model Patch] Native Hub CDP Fetch.enable failed:', error));
        contents.once('destroyed', () => {
            try {
                if (debuggerApi.isAttached())
                    debuggerApi.detach();
            }
            catch {
                // Renderer may already have gone away.
            }
        });
    }
    catch (error) {
        console.error('[Model Patch] Native Hub CDP debugger attach failed:', error);
    }
}
function inspectHubDom(contents) {
    const debuggerApi = contents.debugger;
    if (!debuggerApi || !directApi.hasDirectApiModels())
        return;
    try {
        if (!debuggerApi.isAttached())
            debuggerApi.attach('1.3');
    }
    catch (error) {
        console.error('[Model Patch] Native Hub DOM debugger attach failed:', error);
        return;
    }
    void debuggerApi
        .sendCommand('Runtime.evaluate', {
        expression: `(() => {
        const visible = (node) => {
          if (!node) return false;
          const style = getComputedStyle(node);
          return style.display !== 'none' && style.visibility !== 'hidden' && !node.hidden;
        };
        const nodes = [...document.querySelectorAll('button,[role="button"],[role="menuitem"],[role="option"],textarea,[contenteditable="true"]')];
        return JSON.stringify({
          url: location.href,
          title: document.title,
          bodyText: (document.body?.innerText || '').slice(0, 1200),
          modelSelectors: [...document.querySelectorAll('[data-testid*="model" i],[aria-label*="model" i]')].slice(0, 30).map(node => ({
            tag: node.tagName,
            testid: node.getAttribute('data-testid'),
            aria: node.getAttribute('aria-label'),
            text: (node.innerText || node.textContent || '').trim().slice(0, 160),
            visible: visible(node),
          })),
          controls: nodes.filter(visible).slice(0, 80).map(node => ({
            tag: node.tagName,
            testid: node.getAttribute('data-testid'),
            role: node.getAttribute('role'),
            aria: node.getAttribute('aria-label'),
            text: (node.innerText || node.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 160),
          })),
        });
      })()`,
        returnByValue: true,
        awaitPromise: true,
    })
        .then((result) => {
        const value = result?.result?.result?.value;
        if (typeof value === 'string')
            console.log(`[Model Patch] Native Hub DOM snapshot: ${value}`);
        else
            console.log(`[Model Patch] Native Hub DOM snapshot result: ${JSON.stringify(result)}`);
    })
        .catch((error) => console.error('[Model Patch] Native Hub DOM inspection failed:', error));
}
function installLanguageServerRouting(targetSession, getLanguageServerPort, replaceExisting = false) {
    if (!targetSession || (!replaceExisting && languageServerRoutingSessions.has(targetSession)))
        return;
    languageServerRoutingSessions.add(targetSession);
    targetSession.webRequest.onBeforeRequest((details, callback) => {
        let url;
        try {
            url = new URL(details.url);
        }
        catch {
            callback({});
            return;
        }
        const revertPath = [
            '/exa.language_server_pb.LanguageServerService/RevertToCascadeStep',
            '/LanguageServerService/RevertToCascadeStep',
        ].includes(url.pathname);
        const userStatusPath = [
            '/exa.language_server_pb.LanguageServerService/GetUserStatus',
            '/LanguageServerService/GetUserStatus',
        ].includes(url.pathname);
        const proxyPort = (0, proxy_1.getProxyPort)();
        const lsPort = getLanguageServerPort();
        // Keep this diagnostic before the port/origin filter. A native Hub window
        // can use a separate Electron partition, and that was previously silent
        // when its Undo request bypassed the default session hook.
        if (revertPath) {
            console.log(`[Proxy Intercept] Revert candidate url=${details.url} pathname=${url.pathname} ` +
                `urlPort=${url.port || '(default)'} lsPort=${lsPort || 0} proxyPort=${proxyPort || 0}`);
        }
        if (!proxyPort || !lsPort) {
            callback({});
            return;
        }
        if (!['http:', 'https:'].includes(url.protocol) ||
            !['127.0.0.1', 'localhost'].includes(url.hostname) ||
            Number(url.port) !== lsPort) {
            callback({});
            return;
        }
        if (/(?:\/|\.)LanguageServerService\/SetCloudCodeURL$/.test(url.pathname)) {
            callback({ cancel: true });
        }
        else if (url.pathname === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigs' ||
            url.pathname === '/LanguageServerService/GetCascadeModelConfigs') {
            callback({
                redirectURL: `http://127.0.0.1:${proxyPort}/GetCascadeModelConfigs?ls=${encodeURIComponent(details.url)}`,
            });
        }
        else if (url.pathname === '/exa.language_server_pb.LanguageServerService/GetAvailableModels' ||
            url.pathname === '/LanguageServerService/GetAvailableModels') {
            callback({
                redirectURL: `http://127.0.0.1:${proxyPort}/GetAvailableModels?ls=${encodeURIComponent(details.url)}`,
            });
        }
        else if (userStatusPath) {
            callback({
                redirectURL: `http://127.0.0.1:${proxyPort}/GetUserStatus?ls=${encodeURIComponent(details.url)}`,
            });
        }
        else if (revertPath) {
            console.log(`[Proxy Intercept] Redirecting RevertToCascadeStep to proxy: ${details.url}`);
            callback({
                redirectURL: `http://127.0.0.1:${proxyPort}/RevertToCascadeStep?ls=${encodeURIComponent(details.url)}`,
            });
        }
        else
            callback({});
    });
}
/**
 * Electron permits only one onBeforeRequest callback per session. The vendor
 * Hub installs its own session handlers during app-ready and web-contents
 * creation, so bind once immediately and once on the next turn to make the
 * addon handler the final callback for the native Hub session.
 */
function scheduleLanguageServerRouting(targetSession, getLanguageServerPort) {
    if (!targetSession)
        return;
    installLanguageServerRouting(targetSession, getLanguageServerPort);
    // Vendor session setup can attach a later onBeforeRequest handler while a
    // Hub WebContentsView is being created. Rebind after each of those startup
    // phases; the last registration is the one Electron uses for that session.
    for (const delay of [0, 25, 100, 250, 500, 1000, 2000, 5000]) {
        setTimeout(() => installLanguageServerRouting(targetSession, getLanguageServerPort, true), delay);
    }
    // Antigravity's Hub and browser setup can register another webRequest
    // callback long after startup. Electron keeps only the last callback for a
    // session, so keep our route last while the app is alive. This is required
    // for the native Undo RPC, which otherwise bypasses the conversation-aware
    // proxy and reaches the vendor executor registry directly.
    if (!languageServerRoutingRefresh.has(targetSession)) {
        const refresh = setInterval(() => {
            installLanguageServerRouting(targetSession, getLanguageServerPort, true);
        }, 250);
        languageServerRoutingRefresh.set(targetSession, refresh);
        languageServerRoutingRefreshTimers.add(refresh);
    }
}
function install(getLanguageServerPort) {
    if (installed)
        return;
    installed = true;
    // The Language Server opens conversation databases during startup. Migrate
    // before the vendor launcher can spawn it, otherwise it keeps a legacy Neon
    // identity in its in-memory conversation cache and native Undo still fails
    // after the DB is changed later by the proxy.
    try {
        const migration = (0, conversationIdentityMigration_1.migrateLegacyConversationModelKeys)(undefined, true);
        if (migration.replacements > 0) {
            console.log(`[Conversation Migration] Rewrote ${migration.replacements} legacy Neon model key(s) ` +
                `before Language Server startup in ${migration.filesChanged} conversation database file(s).`);
        }
        if (migration.failures.length > 0) {
            console.error('[Conversation Migration] Failures before Language Server startup:', migration.failures);
        }
    }
    catch (error) {
        console.error('[Conversation Migration] Failed before Language Server startup:', error);
    }
    (0, proxy_1.setLanguageServerPortResolver)(getLanguageServerPort);
    (0, customIpc_1.registerCustomModelHandlers)();
    directApi?.registerDirectApi?.();
    // Keep the vendor Hub as the default Antigravity surface. Direct API is opened
    // explicitly from the injected Custom Models toolbar and does not replace the Hub.
    void electron_1.app.whenReady().then(() => {
        installDirectApiMenu();
        scheduleLanguageServerRouting(electron_1.session.defaultSession, getLanguageServerPort);
        // The vendor Hub runs in its own persistent Electron partition. Its
        // Language Server RPCs therefore do not pass through defaultSession;
        // register the same proxy routing on that partition explicitly so native
        // Undo reaches the conversation-aware RevertToCascadeStep handler.
        const hubSession = electron_1.session.fromPartition?.(HUB_PARTITION);
        if (hubSession)
            scheduleLanguageServerRouting(hubSession, getLanguageServerPort);
    });
    electron_1.app.on('browser-window-created', (_event, win) => {
        installHubAuthPatch(win.webContents, getLanguageServerPort);
        win.webContents.on('did-finish-load', () => {
            setTimeout(() => inspectHubDom(win.webContents), 1000);
        });
        win.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
            if (!isMainFrame || code === -3 || win.isDestroyed())
                return;
            console.error('[Model Patch] Desktop page failed to load:', code, description);
            electron_1.dialog.showErrorBox('Antigravity could not load', `${description} (${code})\n\nCheck the Electron and language-server logs. ` +
                'If this began after an update, reinstall a clean vendor build and run the patch preflight again.');
        });
        win.webContents.on('preload-error', (_event, _preload, error) => {
            console.error('[Model Patch] Preload failed:', error);
        });
    });
    electron_1.app.on('session-created', (targetSession) => {
        scheduleLanguageServerRouting(targetSession, getLanguageServerPort);
    });
    electron_1.app.on('web-contents-created', (_event, contents) => {
        installHubAuthPatch(contents, getLanguageServerPort);
        scheduleLanguageServerRouting(contents.session, getLanguageServerPort);
    });
    electron_1.app.on('will-quit', () => {
        for (const refresh of languageServerRoutingRefreshTimers)
            clearInterval(refresh);
        languageServerRoutingRefreshTimers.clear();
        directApi?.closeDirectApiWindow?.();
        void (0, proxy_1.stopProxy)();
    });
}
function installDirectApiMenu() {
    if (!electron_1.Menu || !electron_1.MenuItem || !directApi.hasDirectApiModels())
        return;
    const menu = electron_1.Menu.getApplicationMenu();
    const fileMenu = menu?.items.find((item) => item.label === 'File')?.submenu;
    if (!fileMenu || fileMenu.items.some((item) => item.id === 'direct-api-custom-provider'))
        return;
    fileMenu.insert(1, new electron_1.MenuItem({
        id: 'direct-api-custom-provider',
        label: 'Direct API (Custom Provider)',
        accelerator: 'CmdOrCtrl+Alt+D',
        click: () => directApi.openDirectApiWindow(true),
    }));
    electron_1.Menu.setApplicationMenu(menu);
}
//# sourceMappingURL=desktop.js.map