import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { NodeDataAdapter } from '../../src/client/nodeDataAdapter.js';
import { eventually } from './eventually.js';

export class UiElement {
  text = '';
  get textContent() { return this.text; }
  set textContent(value: string) { this.text = value; }
  children: UiElement[] = [];
  buttons: any[] = [];
  controls: any[] = [];
  attrs: Record<string, string> = {};
  classList = { add() {}, remove() {} };
  empty() { this.children = []; this.buttons = []; this.controls = []; this.text = ''; }
  addClass() {}
  removeClass() {}
  setText(text: string) { this.text = text; }
  setAttribute(key: string, value: string) { this.attrs[key] = value; }
  removeAttribute(key: string) { delete this.attrs[key]; }
  createEl(_tag: string, options: any = {}) {
    const child = new UiElement(); child.text = options.text || ''; this.children.push(child); return child;
  }
  createDiv(options: any = {}) { return this.createEl('div', options); }
  get allText(): string { return [this.text, ...this.children.map(child => child.allText)].join(' '); }
}

export async function mobileHarness(root: string, serverUrl: string, options: { request?: (request: any, send: () => Promise<any>) => Promise<any>; platform?: 'ios' | 'android' } = {}) {
  const commands = new Map<string, () => Promise<void>>();
  const modals: any[] = [];
  const timers = new Set<any>();
  const listeners = new Map<string, Set<() => void>>();
  const doc: any = {
    hidden: false,
    addEventListener(name: string, listener: () => void) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name)!.add(listener); },
    removeEventListener(name: string, listener: () => void) { listeners.get(name)?.delete(listener); }
  };
  const win: any = {
    ...doc,
    open() {},
    setTimeout(fn: () => void, ms: number) { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout(timer: any) { clearTimeout(timer); timers.delete(timer); },
    setInterval(fn: () => void, ms: number) { const timer = setInterval(fn, ms); timers.add(timer); return timer; },
    clearInterval(timer: any) { clearInterval(timer); timers.delete(timer); }
  };
  class Setting {
    constructor(private element: UiElement) {}
    setName() { return this; }
    setDesc() { return this; }
    control(callback: (control: any) => void, button = false) {
      const control: any = { text: '', disabled: false, value: '', inputEl: {},
        setValue(value: unknown) { control.value = value; return control; },
        addOption() { return control; }, setCta() { return control; }, setWarning() { return control; },
        setButtonText(text: string) { control.text = text; return control; },
        setDisabled(disabled: boolean) { control.disabled = disabled; return control; },
        onChange(fn: any) { control.change = fn; return control; }, onClick(fn: any) { control.click = fn; return control; }
      };
      callback(control); (button ? this.element.buttons : this.element.controls).push(control); return this;
    }
    addButton(callback: any) { return this.control(callback, true); }
    addDropdown(callback: any) { return this.control(callback); }
    addToggle(callback: any) { return this.control(callback); }
    addText(callback: any) { return this.control(callback); }
  }
  class Modal {
    contentEl = new UiElement();
    constructor(public app: any) { modals.push(this); }
    async open() { await (this as any).onOpen(); }
    close() { (this as any).onClose(); }
  }
  class Plugin {
    app: any;
    manifest = { id: 'obts' };
    async loadData() { return { serverUrl, deviceName: 'Recovery device', autoSync: false }; }
    async saveData() {}
    addStatusBarItem() { return new UiElement(); }
    addRibbonIcon() { return new UiElement(); }
    addSettingTab() {}
    addCommand(command: any) { commands.set(command.id, command.callback); }
    registerInterval(timer: any) { win.clearInterval(timer); }
    registerDomEvent() {}
    registerEvent() {}
    registerObsidianProtocolHandler() {}
  }
  const native = new NodeDataAdapter(root);
  // Exercise the mobile metadata-visibility barrier, with a persistent backing store.
  const adapter: any = new Proxy(native, { get(target: any, key) {
    if (key === 'syncFile' || key === 'syncDirectory') return undefined;
    const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
  } });
  const requests: string[] = [];
  const notices: string[] = [];
  const obsidian = {
    Plugin, Modal, Setting,
    PluginSettingTab: class { constructor(public app: any, public plugin: any) {} },
    Notice: class { constructor(message: string) { notices.push(message); } },
    Platform: options.platform === 'android' ? { isMobile: true, isAndroidApp: true } : { isMobile: true, isIosApp: true }, apiVersion: '1.9.12',
    requestUrl: async (request: any) => {
      requests.push(new URL(request.url).pathname);
      const send = async () => {
        const response = await fetch(request.url, { method: request.method, headers: request.headers, ...(request.body === undefined ? {} : { body: request.body }) });
        const arrayBuffer = await response.arrayBuffer();
        const text = Buffer.from(arrayBuffer).toString('utf8');
        return { status: response.status, headers: Object.fromEntries(response.headers), arrayBuffer, text };
      };
      return options.request ? options.request(request, send) : send();
    }
  };
  const module = { exports: {} as any };
  const context = vm.createContext({ module, exports: module.exports, require: (name: string) => {
    if (name !== 'obsidian') throw new Error(`Unexpected runtime dependency: ${name}`); return obsidian;
  }, window: win, document: doc, navigator: { onLine: true }, crypto: webcrypto, console,
  TextEncoder, TextDecoder, AbortController, URL, ArrayBuffer, Uint8Array, setTimeout: win.setTimeout,
  clearTimeout: win.clearTimeout, setInterval: win.setInterval, clearInterval: win.clearInterval });
  vm.runInContext(await readFile('obsidian-plugin/main.js', 'utf8'), context);
  const plugin = new module.exports();
  plugin.app = {
    vault: { adapter, getName: () => 'Recovery vault', on() {}, createBinary: (path: string, bytes: ArrayBuffer) => native.writeBinaryExclusive(path, bytes) },
    workspace: { on: () => ({ unsubscribe: () => undefined }), onLayoutReady() {}, getLeavesOfType: () => [] }
  };
  await plugin.onload();
  await plugin.initializeClient();
  // The plugin's unload closes its device-status reporter without waiting for the send it already
  // started, so a fixture that removes its root right afterwards deletes a vault the request is still
  // reading. Drain what the client still owes while the reporter is open, then unload.
  async function dispose() {
    for (const modal of modals) modal.close();
    await plugin.client.flushDeviceStatusReports?.().catch(() => undefined);
    plugin.onunload();
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    timers.clear();
  }
  return {
    plugin, core: plugin.client, adapter, commands, requests, notices, modals, context,
    async open() {
      await whenSyncLeaseFree(plugin);
      await commands.get('obts-setup-sync')!();
      const modal = modals.at(-1);
      await waitUntil(() => modal.contentEl.buttons.length > 0);
      return modal;
    },
    foreground() { doc.hidden = false; for (const listener of listeners.get('visibilitychange') || []) listener(); },
    hide() { doc.hidden = true; for (const listener of listeners.get('visibilitychange') || []) listener(); },
    dispose
  };
}

export type MobileHarness = Awaited<ReturnType<typeof mobileHarness>>;

export async function waitUntil(predicate: () => boolean | Promise<boolean>): Promise<void> {
  await eventually(predicate);
}

/**
 * Waits until the plugin's single sync lease is free and no attempt of its own is pending.
 *
 * The plugin runs one attempt at a time behind one lease, and it schedules attempts of its own: the
 * startup catch-up after initialization, a watcher debounce, the wake after a resume and the settle wake
 * that follows every attempt. One attempt at a time is the product rule, and an exclusive action that
 * arrives while one holds the lease is refused with `sync_lease_blocked` — the right answer to a user who
 * asked mid-attempt, and a race for a test that drove the same button a millisecond earlier. Waiting for
 * the attempt the plugin is already running and dropping the timer it has armed keeps what a case asserts
 * about its own action without depending on which attempt got there first.
 */
export async function whenSyncLeaseFree(plugin: any): Promise<void> {
  for (;;) {
    // A lease a dead plugin still owns is not something to wait for: the action that follows reports it.
    if (plugin.operationAvailability() === 'busy') {
      await waitUntil(() => plugin.operationAvailability() !== 'busy');
      continue;
    }
    if (plugin.queuedSyncTimer === null) return;
    clearTimeout(plugin.queuedSyncTimer);
    plugin.queuedSyncTimer = null;
  }
}

/** Runs the attempt the plugin has queued — the one its own debounce would dispatch — and waits for it. */
export async function runQueuedAttempt(plugin: any): Promise<void> {
  await whenSyncLeaseFree(plugin);
  await plugin.runQueuedSync();
}

export async function click(modal: any, text: string) {
  const button = modal.contentEl.buttons.find((candidate: any) => candidate.text === text);
  if (!button || button.disabled) throw new Error(`UI action unavailable: ${text}`);
  if (modal.plugin) await whenSyncLeaseFree(modal.plugin);
  await button.click();
}

/**
 * Runs one exclusive action once the plugin's lease is free, retrying the refusal itself.
 *
 * A test that drives the plugin's own seam can still lose the lease to an attempt the plugin started
 * between the check and the action. Only `sync_lease_blocked` is retried — the correct answer to a caller
 * that arrived mid-attempt — and it is retried until it is accepted, so the verdict does not depend on how
 * long the lease took to free. Every other outcome is returned unchanged.
 */
export async function runOnceLeaseIsFree(h: MobileHarness, action: () => Promise<unknown>): Promise<unknown> {
  for (;;) {
    await whenSyncLeaseFree(h.plugin);
    try {
      return await h.plugin.runExclusiveAction(action);
    } catch (error) {
      if ((error as { code?: string }).code !== 'sync_lease_blocked') throw error;
    }
  }
}
