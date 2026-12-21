import { BrowserWindow, app, ipcMain, type BrowserWindowInstance } from 'electron';
import log from 'electron-log';
import { Writable } from 'node:stream';
import * as path from 'node:path';
import { loadCustomModels, type CustomModel } from './proxy';
import { runCustomModelRequest } from './proxy/customRequest';
import type { GeminiBody } from './proxy/requestOptions';

// The vendor Hub is always the primary surface. The standalone Direct API
// window is opened explicitly from the menu or Custom Models settings.
// Set ANTIGRAVITY_DIRECT_API=1 only for development experiments that embed it.
const DIRECT_API_ENABLED = process.env.ANTIGRAVITY_DIRECT_API === '1';
const DIRECT_API_WINDOW_ENABLED = process.env.ANTIGRAVITY_DIRECT_API_WINDOW === '1';
const MAX_PROMPT_BYTES = 256 * 1024;
const MAX_HISTORY_MESSAGES = 100;

interface DirectMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface DirectGenerateInput {
  model: string;
  prompt: string;
  history?: DirectMessage[];
}

interface DirectModel {
  name: string;
  displayName: string;
  description: string;
  provider: string;
  externalModelName: string;
  supportsVision?: boolean;
  supportsThinking?: boolean;
}

interface DirectGenerateResult {
  success: boolean;
  text?: string;
  model?: string;
  error?: string;
  status?: number;
}

function publicModels(): DirectModel[] {
  return loadCustomModels()
    .filter((model) => model.enabled !== false)
    .map((model) => ({
      name: model.name,
      displayName: model.displayName || model.name,
      description: model.description || '',
      provider: model.provider,
      externalModelName: model.externalModelName,
      supportsVision: model.supportsVision,
      supportsThinking: model.supportsThinking,
    }));
}

function validateInput(value: unknown): DirectGenerateInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Direct API request');
  const input = value as Record<string, unknown>;
  if (typeof input.model !== 'string' || !input.model.trim()) throw new Error('Select a configured model');
  if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new Error('Enter a prompt');
  const history = input.history;
  if (history !== undefined) {
    if (!Array.isArray(history) || history.length > MAX_HISTORY_MESSAGES)
      throw new Error(`History must contain at most ${MAX_HISTORY_MESSAGES} messages`);
    for (const message of history) {
      if (
        !message ||
        typeof message !== 'object' ||
        !['user', 'assistant'].includes((message as Record<string, unknown>).role as string) ||
        typeof (message as Record<string, unknown>).content !== 'string'
      )
        throw new Error('History contains an invalid message');
    }
  }
  const promptBytes = Buffer.byteLength(input.prompt, 'utf8');
  const historyBytes = Buffer.byteLength(JSON.stringify(history || []), 'utf8');
  if (promptBytes + historyBytes > MAX_PROMPT_BYTES) throw new Error('Prompt and history exceed 256 KiB');
  return {
    model: input.model,
    prompt: input.prompt,
    history: history as DirectMessage[] | undefined,
  };
}

class DirectResponse extends Writable {
  statusCode = 200;
  headersSent = false;
  private readonly chunks: Buffer[] = [];

  writeHead(status: number): this {
    this.statusCode = status;
    this.headersSent = true;
    return this;
  }

  getBody(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }

  _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (Buffer.byteLength(Buffer.concat([...this.chunks, bytes])) > 4 * 1024 * 1024) {
      callback(new Error('Direct API response exceeds 4 MB'));
      return;
    }
    this.chunks.push(bytes);
    callback();
  }
}

function textFromResponse(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error('The provider returned invalid JSON');
  }
  const candidates = (parsed as { candidates?: unknown[] })?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) throw new Error('The provider returned no candidates');
  const parts = (candidates[0] as { content?: { parts?: unknown[] } })?.content?.parts;
  if (!Array.isArray(parts)) throw new Error('The provider returned no text');
  const text = parts
    .filter((part): part is { text: string; thought?: boolean } => {
      return !!part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string';
    })
    .filter((part) => part.thought !== true)
    .map((part) => part.text)
    .join('');
  if (!text.trim()) throw new Error('The provider returned no text');
  return text;
}

async function generate(inputValue: unknown): Promise<DirectGenerateResult> {
  try {
    const input = validateInput(inputValue);
    const models = loadCustomModels();
    const model = models.find((candidate) => candidate.name === input.model && candidate.enabled !== false);
    if (!model) throw new Error('The selected model is not enabled or no longer exists');
    const conversationId = `direct-api-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const contents = [
      ...(input.history || []).map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.content }],
      })),
      { role: 'user', parts: [{ text: input.prompt }] },
    ];
    const response = new DirectResponse();
    response.on('error', () => undefined);
    await runCustomModelRequest(
      response as unknown as import('node:http').ServerResponse,
      model,
      {
        conversationId,
        sessionId: conversationId,
        contents,
        generationConfig: {
          maxOutputTokens: model.maxOutputTokens,
        },
      } as GeminiBody,
      false,
      models,
      false,
    );
    if (response.statusCode < 200 || response.statusCode >= 300) {
      let message = `Provider request failed (HTTP ${response.statusCode})`;
      try {
        const parsed = JSON.parse(response.getBody()) as { error?: { message?: string } };
        if (parsed.error?.message) message = parsed.error.message;
      } catch {
        // Keep the bounded generic status message.
      }
      return { success: false, status: response.statusCode, error: message };
    }
    return { success: true, model: model.name, text: textFromResponse(response.getBody()) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Direct API request failed' };
  }
}

const DIRECT_HTML = String.raw`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Antigravity Direct API</title>
<style>
:root{color-scheme:dark;font-family:Inter,Segoe UI,system-ui,sans-serif;background:#111318;color:#f4f5f7}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 15% 0,#252b3a 0,#111318 44%);min-height:100vh}
.shell{max-width:1100px;margin:0 auto;padding:28px 28px 36px}.top{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:24px}
h1{font-size:24px;margin:0 0 6px}.sub{color:#9da5b5;font-size:13px}.pill{border:1px solid #384359;border-radius:999px;padding:8px 12px;color:#aeb9d1;font-size:12px}
.card{background:#181c25;border:1px solid #2b3342;border-radius:16px;box-shadow:0 18px 55px #0005;padding:20px}.row{display:flex;gap:14px;align-items:center}.field{display:flex;flex-direction:column;gap:8px;flex:1}label{font-size:12px;color:#9da5b5}
select,textarea{width:100%;background:#10131a;color:#f4f5f7;border:1px solid #374154;border-radius:10px;padding:12px;font:inherit;outline:none}select:focus,textarea:focus{border-color:#7b9cff}
textarea{min-height:128px;resize:vertical;line-height:1.5}.history{display:flex;flex-direction:column;gap:12px;min-height:120px;max-height:430px;overflow:auto;margin:20px 0}
.bubble{border-radius:12px;padding:12px 14px;white-space:pre-wrap;line-height:1.55;max-width:88%;overflow-wrap:anywhere}.user{align-self:flex-end;background:#294172}.assistant{align-self:flex-start;background:#252b37}
button{border:0;border-radius:10px;padding:11px 18px;background:#6d8cff;color:white;font-weight:600;cursor:pointer}button:disabled{opacity:.5;cursor:default}.muted{color:#9da5b5;font-size:13px}.error{color:#ff9f9f;white-space:pre-wrap;margin-top:12px}
</style></head><body><main class="shell"><div class="top"><div><h1>Antigravity Direct API</h1><div class="sub">直接调用已配置的 Provider，无需 Google 登录</div></div><div class="pill">LOCAL · DIRECT</div></div>
<section class="card"><div class="row"><div class="field"><label for="model">Provider Model</label><select id="model"></select></div><div id="provider" class="muted"></div></div>
<div id="history" class="history"><div class="muted">输入消息后开始对话。</div></div>
<textarea id="prompt" placeholder="发送消息…"></textarea><div class="row" style="justify-content:space-between;margin-top:12px"><div id="status" class="muted"></div><button id="send">发送</button></div><div id="error" class="error"></div></section></main>
<script>
const api=window.directApi;const modelEl=document.getElementById('model'),providerEl=document.getElementById('provider'),historyEl=document.getElementById('history'),promptEl=document.getElementById('prompt'),sendEl=document.getElementById('send'),statusEl=document.getElementById('status'),errorEl=document.getElementById('error');let models=[];let messages=[];
function renderModels(){modelEl.innerHTML=models.map(m=>'<option value="'+esc(m.name)+'">'+esc(m.displayName)+'</option>').join('');updateProvider();}
function updateProvider(){const m=models.find(x=>x.name===modelEl.value);providerEl.textContent=m?m.provider+' · '+m.externalModelName:'';}
function esc(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function renderHistory(){historyEl.innerHTML=messages.length?messages.map(m=>'<div class="bubble '+m.role+'">'+esc(m.content)+'</div>').join(''):'<div class="muted">输入消息后开始对话。</div>';historyEl.scrollTop=historyEl.scrollHeight;}
async function init(){try{models=await api.listModels();if(!models.length){statusEl.textContent='尚未配置启用的 Custom Provider';sendEl.disabled=true;return;}renderModels();}catch(e){errorEl.textContent=e.message||String(e);}}
modelEl.onchange=updateProvider;promptEl.onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter')send();};sendEl.onclick=send;
async function send(){const prompt=promptEl.value.trim();if(!prompt||sendEl.disabled)return;errorEl.textContent='';messages.push({role:'user',content:prompt});renderHistory();promptEl.value='';sendEl.disabled=true;statusEl.textContent='请求中…';try{const result=await api.generate({model:modelEl.value,prompt,history:messages.slice(0,-1)});if(!result.success)throw new Error(result.error||'请求失败');messages.push({role:'assistant',content:result.text});renderHistory();statusEl.textContent='完成';}catch(e){messages.pop();renderHistory();errorEl.textContent=e.message||String(e);statusEl.textContent='失败';}finally{sendEl.disabled=false;promptEl.focus();}}
init();
</script></body></html>`;

let directWindow: BrowserWindowInstance | undefined;
let registered = false;
let creatingDirectWindow = false;
const directWindowCandidates = new WeakMap<object, number>();

function getAntigravityWindows(): BrowserWindowInstance[] {
  return BrowserWindow.getAllWindows();
}

export function isDirectApiMode(): boolean {
  return DIRECT_API_ENABLED;
}

export function hasDirectApiModels(): boolean {
  return publicModels().length > 0;
}

export function isDirectApiWindow(window: BrowserWindowInstance): boolean {
  return directWindow === window;
}

export function hasEmbeddedDirectApiWindow(): boolean {
  return Boolean(directWindow && !directWindow.isDestroyed());
}

export function isCreatingDirectApiWindow(): boolean {
  return creatingDirectWindow;
}

/** Replace the vendor Hub document inside an existing Antigravity window. */
export function embedDirectApiInWindow(window: BrowserWindowInstance): void {
  if (!DIRECT_API_ENABLED || !publicModels().length || window.isDestroyed()) return;
  if (directWindow && directWindow !== window && !directWindow.isDestroyed()) return;
  directWindow = window;
  window.setTitle('Antigravity · Direct API');
  const contents = window.webContents as typeof window.webContents & {
    stop?: () => void;
    on: (event: string, listener: (event: { preventDefault: () => void }, url: string) => void) => void;
  };
  const blockVendorNavigation = (event: { preventDefault: () => void }, url: string): void => {
    if (!url.startsWith('data:text/html')) event.preventDefault();
  };
  contents.on('will-navigate', blockVendorNavigation);
  contents.on('will-frame-navigate', blockVendorNavigation);
  contents.stop?.();
  log.info('[Direct API] Embedding local page in Antigravity window');
  void window
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DIRECT_HTML)}`)
    .then(() => {
      if (!window.isDestroyed()) {
        window.show();
        window.focus();
        log.info('[Direct API] Embedded page loaded in Antigravity window');
      }
    })
    .catch((error) => log.error('[Direct API] Embedded page failed to load:', error));
}

/** Catch the vendor window when its startup creates it after our ready callback. */
export function embedExistingDirectApiWindow(): void {
  const models = publicModels();
  if (!DIRECT_API_ENABLED || !models.length || directWindow) return;
  const windows = getAntigravityWindows();
  const window = windows.find((candidate) => !candidate.isDestroyed());
  log.info(`[Direct API] Existing-window scan: ${windows.length} window(s), ${models.length} model(s)`);
  if (!window) return;
  const now = Date.now();
  const firstSeen = directWindowCandidates.get(window) ?? now;
  directWindowCandidates.set(window, firstSeen);
  if (now - firstSeen < 1000) return;
  embedDirectApiInWindow(window);
}

export function registerDirectApi(): void {
  if (registered) return;
  registered = true;
  log.info('[Direct API] IPC handlers registered');
  ipcMain.handle('direct-api:list-models', () => publicModels());
  ipcMain.handle('direct-api:generate', (_event, input: unknown) => generate(input));
  ipcMain.handle('direct-api:open', () => {
    openDirectApiWindow(true);
    return { success: true };
  });
}

export function openDirectApiWindow(force = false): void {
  if ((!force && !DIRECT_API_WINDOW_ENABLED) || (directWindow && !directWindow.isDestroyed())) return;
  const models = publicModels();
  if (!models.length) {
    log.info('[Direct API] No enabled custom models; window not opened');
    return;
  }
  log.info(`[Direct API] Opening local window with ${models.length} enabled model(s)`);
  creatingDirectWindow = true;
  try {
    directWindow = new BrowserWindow({
      width: 1120,
      height: 820,
      minWidth: 760,
      minHeight: 600,
      title: 'Antigravity Direct API',
      backgroundColor: '#111318',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        preload: path.join(__dirname, 'directApiPreload.js'),
      },
    });
  } finally {
    creatingDirectWindow = false;
  }
  if (!directWindow) return;
  directWindow.on('closed', () => {
    log.info('[Direct API] Window closed');
    directWindow = undefined;
  });
  void directWindow
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DIRECT_HTML)}`)
    .then(() => {
      if (!directWindow || directWindow.isDestroyed()) return;
      directWindow.show();
      directWindow.focus();
      log.info('[Direct API] Local window loaded and shown');
    })
    .catch((error) => log.error('[Direct API] Local window failed to load:', error));
}

export function installDirectApiWindowPolicy(): void {
  app.on('browser-window-created', (_event, window) => {
    const models = publicModels();
    log.info(`[Direct API] browser-window-created: ${models.length} model(s), creating=${creatingDirectWindow}, owned=${Boolean(directWindow)}`);
    if (!DIRECT_API_ENABLED || !models.length || creatingDirectWindow || directWindow) return;
    directWindow = window;
    window.setTitle('Antigravity · Direct API');
    window.webContents.on('will-navigate', (event: { preventDefault: () => void }, url: string) => {
      if (!url.startsWith('data:text/html')) event.preventDefault();
    });
    window.on('closed', () => {
      if (directWindow === window) directWindow = undefined;
    });
    void window
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DIRECT_HTML)}`)
      .then(() => {
        if (!window.isDestroyed()) {
          window.show();
          window.focus();
          log.info('[Direct API] Embedded page loaded in Antigravity main window');
        }
      })
      .catch((error) => log.error('[Direct API] Embedded page failed to load:', error));
  });
}

export function closeDirectApiWindow(): void {
  if (directWindow && !directWindow.isDestroyed()) directWindow.close();
  directWindow = undefined;
}

void app;
