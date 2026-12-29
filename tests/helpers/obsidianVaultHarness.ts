import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

import { parse as parseYaml } from 'yaml';

import { NodeDataAdapter } from '../../src/client/nodeDataAdapter.js';
import { eventually } from './eventually.js';

/**
 * Runs the built plugin artifact (`obsidian-plugin/main.js`) inside a VM whose
 * `obsidian` module is a small stand-in over a real vault directory. Only the
 * API surface a uid/reference pass touches is modelled: the vault's files, one
 * workspace leaf per open file, the metadata cache, commands, menus, the
 * protocol handler and the clipboard. A server, when the test uses one, is real
 * and reached through `requestUrl`.
 */

export class HarnessElement {
  text = '';
  tag = '';
  classes: string[] = [];
  children: HarnessElement[] = [];
  buttons: any[] = [];
  controls: any[] = [];
  attrs: Record<string, string> = {};
  classList = {
    add: (value: string) => { this.classes.push(value); },
    remove: (value: string) => { this.classes = this.classes.filter((entry) => entry !== value); }
  };
  constructor(tag = 'div') { this.tag = tag; }
  get textContent() { return this.text; }
  set textContent(value: string) { this.text = value; }
  empty() { this.children = []; this.buttons = []; this.controls = []; this.text = ''; }
  addClass(value: string) { this.classes.push(value); }
  removeClass(value: string) { this.classes = this.classes.filter((entry) => entry !== value); }
  setText(value: string) { this.text = value; }
  setAttribute(key: string, value: string) { this.attrs[key] = value; }
  removeAttribute(key: string) { delete this.attrs[key]; }
  createEl(tag: string, options: any = {}) {
    const child = new HarnessElement(tag);
    child.text = options.text || '';
    if (options.cls) child.classes.push(options.cls);
    this.children.push(child);
    return child;
  }
  createDiv(options: any = {}) { return this.createEl('div', options); }
  get allText(): string { return [this.text, ...this.children.map((child) => child.allText)].join(' '); }
}

function frontmatterFrom(content: string): Record<string, unknown> {
  const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const match = /^---[ \t]*\r?\n([\s\S]*?)^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/mu.exec(text);
  if (!match) return {};
  try {
    const parsed = parseYaml(match[1] ?? '');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export type VaultHarnessOptions = {
  root: string;
  serverUrl: string;
  vaultName?: string;
  /** `desktop-mobile-ui` is a desktop app that emulates the mobile interface. */
  platform?: 'desktop' | 'desktop-mobile-ui' | 'mobile';
  /** The view a leaf gets when the plugin opens a file. */
  leafViewFor?: (path: string) => any;
};

export async function createObsidianVaultHarness(options: VaultHarnessOptions) {
  const adapter = new NodeDataAdapter(options.root);
  const commands = new Map<string, () => Promise<void>>();
  const protocolHandlers = new Map<string, (params: Record<string, string>) => unknown>();
  const modals: any[] = [];
  const notices: string[] = [];
  const clips: string[] = [];
  const openedFiles: string[] = [];
  const vaultListeners = new Map<string, Array<(file: any, oldPath?: string) => void>>();
  const workspaceListeners = new Map<string, Array<(...args: any[]) => void>>();
  const layoutReadyCallbacks: Array<() => void> = [];
  const timers = new Set<any>();
  const leaves: any[] = [];
  let markdownLeaves: any[] = [];
  let activeFile: any = null;
  let activeLeaf: any = null;

  const win: any = {
    open() {},
    setTimeout(fn: () => void, ms: number) { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout(timer: any) { clearTimeout(timer); timers.delete(timer); },
    // The plugin's background interval has no role in these tests.
    setInterval: () => 0,
    clearInterval() {},
    addEventListener() {},
    removeEventListener() {}
  };
  const doc: any = { hidden: false, addEventListener() {}, removeEventListener() {} };

  class Setting {
    constructor(private element: any) {}
    setName() { return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    control(callback: (control: any) => void, button = true) {
      const self = this;
      const control: any = {
        text: '', disabled: false, value: '',
        setValue(value: unknown) { control.value = value; return control; },
        addOption() { return control; },
        setCta() { return control; },
        setWarning() { return control; },
        setButtonText(text: string) { control.text = text; return control; },
        setDisabled(disabled: boolean) { control.disabled = disabled; return control; },
        onChange(fn: any) { control.change = fn; return control; },
        onClick(fn: any) { control.click = fn; return control; }
      };
      callback(control);
      (button ? self.element.buttons : self.element.controls).push(control);
      return this;
    }
    addButton(callback: any) { return this.control(callback, true); }
    addDropdown(callback: any) { return this.control(callback, false); }
    addToggle(callback: any) { return this.control(callback, false); }
    addText(callback: any) { return this.control(callback, false); }
  }

  class Modal {
    contentEl = new HarnessElement('div');
    titleEl = new HarnessElement('div');
    constructor(public app: any) { modals.push(this); }
    async open() { await (this as any).onOpen?.(); }
    close() { (this as any).onClose?.(); }
  }

  class Plugin {
    app: any;
    manifest = { id: 'obts' };
    async loadData() { return { serverUrl: options.serverUrl, deviceName: 'uid test device', autoSync: false }; }
    async saveData() {}
    addStatusBarItem() { return new HarnessElement('span'); }
    addRibbonIcon() { return new HarnessElement('span'); }
    addSettingTab() {}
    addCommand(command: { id: string; callback: () => Promise<void> }) { commands.set(command.id, command.callback); }
    registerInterval(timer: any) { win.clearInterval(timer); }
    registerDomEvent() {}
    registerEvent() {}
    registerObsidianProtocolHandler(name: string, handler: (params: Record<string, string>) => unknown) { protocolHandlers.set(name, handler); }
  }

  const fileFor = (path: string) => ({ path, name: path.split('/').at(-1) ?? path, basename: path.replace(/\.[^.]+$/u, ''), extension: path.split('.').at(-1) ?? '', stat: { mtime: Date.now(), ctime: Date.now(), size: 0 }, children: undefined });
  const markdownCaches = new Map<string, { frontmatter: Record<string, unknown> }>();
  let vaultFiles: any[] = [];
  async function refreshFiles() {
    const collected: any[] = [];
    markdownCaches.clear();
    const walk = async (dir: string): Promise<void> => {
      const listing = await adapter.list(dir);
      for (const folder of listing.folders) await walk(folder);
      for (const file of listing.files) {
        const entry = fileFor(file);
        collected.push(entry);
        if (entry.path.toLowerCase().endsWith('.md')) {
          try {
            markdownCaches.set(entry.path, { frontmatter: frontmatterFrom(await adapter.read(entry.path)) });
          } catch {
            // An unreadable note has no cache entry, so lookups fall back to reading the file.
          }
        }
      }
    };
    await walk('');
    vaultFiles = collected.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  }
  await refreshFiles();

  const vault: any = {
    adapter,
    getName: () => options.vaultName ?? 'Uid test vault',
    on(name: string, listener: (file: any, oldPath?: string) => void) {
      if (!vaultListeners.has(name)) vaultListeners.set(name, []);
      vaultListeners.get(name)!.push(listener);
      return { name, unsubscribe: () => undefined };
    },
    getAbstractFileByPath: (path: string) => (vaultFiles.some((file) => file.path === path) ? fileFor(path) : null),
    getFiles: () => vaultFiles,
    getMarkdownFiles: () => vaultFiles.filter((file) => file.path.endsWith('.md')),
    async read(file: any) { return await adapter.read(file.path); },
    async modify(file: any, data: string) {
      await adapter.write(file.path, data);
      await refreshFiles();
      emitVault('modify', fileFor(file.path));
    },
    async process(file: any, transform: (data: string) => string) {
      const data = await adapter.read(file.path);
      const next = transform(data);
      if (next !== data) await vault.modify(file, next);
      return next;
    }
  };

  const workspace: any = {
    on(name: string, listener: (...args: any[]) => void) {
      if (!workspaceListeners.has(name)) workspaceListeners.set(name, []);
      workspaceListeners.get(name)!.push(listener);
      return { name, unsubscribe: () => undefined };
    },
    onLayoutReady(callback: () => void) { layoutReadyCallbacks.push(callback); },
    getLeavesOfType(type: string) { return type === 'markdown' ? markdownLeaves : leaves; },
    getActiveFile: () => activeFile,
    get activeLeaf() { return activeLeaf; },
    getLeaf: (_newLeaf?: boolean) => {
      const leaf: any = {
        view: null,
        async openFile(file: any) {
          openedFiles.push(file.path);
          leaf.view = options.leafViewFor?.(file.path) ?? { getViewType: () => 'markdown', file, editor: { getValue: () => '' } };
        }
      };
      leaves.push(leaf);
      return leaf;
    }
  };

  const obsidian = {
    Plugin,
    PluginSettingTab: class { constructor(public app: any, public plugin: any) {} clearOperationRefreshTimer() {} },
    Setting,
    Modal,
    Notice: class { constructor(message: string) { notices.push(message); } },
    Platform: options.platform === 'mobile' ? { isMobile: true, isAndroidApp: true } : { isMobile: options.platform === 'desktop-mobile-ui', isDesktopApp: true },
    apiVersion: '1.9.12',
    requestUrl: async (request: any) => {
      const response = await fetch(request.url, { method: request.method, headers: request.headers, ...(request.body === undefined ? {} : { body: request.body }) });
      const arrayBuffer = await response.arrayBuffer();
      const text = Buffer.from(arrayBuffer).toString('utf8');
      let json: unknown;
      try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
      return { status: response.status, headers: Object.fromEntries(response.headers), arrayBuffer, text, json };
    }
  };

  function emitVault(name: string, file: any, oldPath?: string) {
    for (const listener of vaultListeners.get(name) || []) listener(file, oldPath);
  }

  const module = { exports: {} as any };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require: (name: string) => { if (name !== 'obsidian') throw new Error(`Unexpected runtime dependency: ${name}`); return obsidian; },
    window: win,
    document: doc,
    navigator: { onLine: true, clipboard: { async writeText(value: string) { clips.push(value); } } },
    crypto: webcrypto,
    console,
    TextEncoder,
    TextDecoder,
    AbortController,
    URL,
    Blob,
    Response,
    Request,
    Headers,
    ArrayBuffer,
    Uint8Array,
    // Obsidian's own canvas objects live in the same realm as the plugin, so the
    // collection types it checks with instanceof must be this realm's types.
    Set,
    Map,
    WeakMap,
    WeakSet,
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval
  });
  Object.assign(context, { globalThis: context });
  vm.runInContext(await readFile('obsidian-plugin/main.js', 'utf8'), context);

  const app: any = {
    vault,
    workspace,
    metadataCache: { getFileCache: (file: any) => markdownCaches.get(file?.path) ?? null },
    setting: { open: () => undefined, openTabById: () => undefined }
  };
  const plugin: any = new module.exports();
  plugin.app = app;
  await plugin.onload();

  const harness = {
    plugin,
    app,
    adapter,
    commands,
    protocolHandlers,
    modals,
    notices,
    clips,
    openedFiles,
    leaves,
    context,
    emitVault,
    fileFor,
    setMarkdownLeaves(entries: any[]) { markdownLeaves = entries; leaves.length = 0; leaves.push(...entries); },
    setActiveFile(file: any) { activeFile = file; },
    refreshFiles,
    setActiveLeaf(leaf: any) { activeLeaf = leaf; },
    /** Fires a workspace menu event and returns the items the plugin added. */
    fireMenu(name: 'editor-menu' | 'file-menu', ...args: any[]) {
      const items: any[] = [];
      const menu = {
        addItem(configure: (item: any) => void) {
          const item: any = {
            title: '', icon: '',
            setTitle(value: string) { item.title = value; return item; },
            setIcon(value: string) { item.icon = value; return item; },
            onClick(handler: () => void) { item.click = handler; return item; }
          };
          configure(item);
          items.push(item);
          return item;
        }
      };
      for (const listener of workspaceListeners.get(name) || []) listener(menu, ...args);
      return items;
    },
    workspaceListeners,
    /** Runs the one layout-ready callback the plugin registered. */
    async layoutReady() {
      for (const callback of layoutReadyCallbacks.splice(0)) callback();
      await plugin.initializeClient();
    },
    /** Clicks the last opened modal's button by its label. */
    async clickModal(label: string) {
      const modal = modals.at(-1);
      if (!modal) throw new Error('No modal is open.');
      const button = modal.contentEl.buttons.find((entry: any) => entry.text === label);
      if (!button) throw new Error(`Modal has no "${label}" button: ${modal.contentEl.buttons.map((entry: any) => entry.text).join(', ')}`);
      await button.click();
      return modal;
    },
    async runCommand(id: string) {
      const callback = commands.get(id);
      if (!callback) throw new Error(`No command "${id}" is registered: ${[...commands.keys()].join(', ')}`);
      await callback();
    },
    async dispose() {
      plugin.onunload();
      for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
      timers.clear();
    }
  };
  return harness;
}

export type VaultHarness = Awaited<ReturnType<typeof createObsidianVaultHarness>>;

export async function waitUntil(predicate: () => boolean | Promise<boolean>): Promise<void> {
  await eventually(predicate);
}
