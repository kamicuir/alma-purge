import assert from 'node:assert/strict';
import { activate } from '../main.js';

function mockContext() {
  const settingsMap = new Map();
  const storageMap = new Map();
  const handlers = new Map();
  const commandMap = new Map();
  const toolMap = new Map();
  const notifications = [];
  let settingsListener = null;
  let inputQueue = [];
  let pickQueue = [];
  let confirmQueue = [];

  const context = {
    id: 'alma-purge',
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    settings: {
      get: (key, fallback) => (settingsMap.has(key) ? settingsMap.get(key) : fallback),
      update: async (key, value) => {
        const oldValue = settingsMap.get(key);
        settingsMap.set(key, value);
        settingsListener?.({ key, oldValue, newValue: value });
      },
      onDidChange: (fn) => {
        settingsListener = fn;
        return { dispose: () => { settingsListener = null; } };
      },
    },
    storage: {
      local: {
        get: async (key) => storageMap.get(key),
        set: async (key, value) => { storageMap.set(key, structuredClone(value)); },
        delete: async (key) => { storageMap.delete(key); },
        clear: async () => { storageMap.clear(); },
      },
    },
    commands: {
      register: (id, handler) => {
        commandMap.set(id, handler);
        return { dispose: () => commandMap.delete(id) };
      },
      execute: async (id, ...args) => commandMap.get(id)(...args),
    },
    events: {
      on: (name, handler) => {
        if (!handlers.has(name)) handlers.set(name, []);
        handlers.get(name).push(handler);
        return { dispose() {} };
      },
      once: (name, handler) => context.events.on(name, handler),
    },
    ui: {
      showNotification: (message, options) => notifications.push({ message, options }),
      showWarning: (message) => notifications.push({ message, options: { type: 'warning' } }),
      showError: (message) => notifications.push({ message, options: { type: 'error' } }),
      showInputBox: async () => inputQueue.shift(),
      showQuickPick: async () => pickQueue.shift(),
      showConfirmDialog: async () => confirmQueue.shift() ?? false,
      createStatusBarItem: () => ({
        text: '', tooltip: '', command: '',
        show() {}, hide() {}, dispose() {},
      }),
    },
    tools: {
      register: (id, definition) => {
        toolMap.set(id, definition);
        return { dispose: () => toolMap.delete(id) };
      },
    },
  };

  return {
    context,
    settingsMap,
    storageMap,
    notifications,
    commands: commandMap,
    tools: toolMap,
    queueInput: (...values) => { inputQueue.push(...values); },
    queuePick: (...values) => { pickQueue.push(...values); },
    queueConfirm: (...values) => { confirmQueue.push(...values); },
    async willSend(input) {
      const output = {};
      for (const handler of handlers.get('chat.message.willSend') ?? []) {
        await handler(input, output);
      }
      return output;
    },
    async willExecuteTool(input) {
      const output = {};
      for (const handler of handlers.get('tool.willExecute') ?? []) {
        await handler(input, output);
      }
      return output;
    },
  };
}

const mock = mockContext();
const activation = await activate(mock.context);

// Registration surface
assert.equal(mock.commands.size, 14, 'registers 14 commands');
assert.deepEqual(
  [...mock.tools.keys()].sort(),
  ['purge_apply', 'purge_reset_injection', 'purge_revert', 'purge_rules', 'purge_save_prompt', 'purge_status'],
);
assert.ok(mock.settingsMap.get('almaPurge.prompt').length > 0, 'seeds default prompt');

// Not applied yet: no injection
let out = await mock.willSend({ threadId: 't1', content: '你好', model: 'gpt-5' });
assert.equal(out.content, undefined);

// Apply with a custom prompt + per-model overrides
await mock.context.settings.update('almaPurge.prompt', '通用规则');
await mock.context.settings.update(
  'almaPurge.modelOverrides',
  JSON.stringify({ 'gpt-5': 'GPT 专属规则', 'deepseek-*': 'DeepSeek 规则', 'quiet-model': '' }),
);
const applied = await mock.commands.get('alma-purge.apply')();
assert.equal(applied.injecting, true);

out = await mock.willSend({ threadId: 't1', content: '你好', model: 'gpt-5' });
assert.match(out.content, /GPT 专属规则/);
assert.match(out.content, /\n\n你好$/);

// Same thread again (first-mode): no second injection
out = await mock.willSend({ threadId: 't1', content: '第二条', model: 'gpt-5' });
assert.equal(out.content, undefined);

// Prefix override in a new thread
out = await mock.willSend({ threadId: 't2', content: 'hi', model: 'deepseek-v4' });
assert.match(out.content, /DeepSeek 规则/);

// Empty override = no injection for that model
out = await mock.willSend({ threadId: 't3', content: 'hi', model: 'quiet-model' });
assert.equal(out.content, undefined);

// Base prompt for an unmatched model
out = await mock.willSend({ threadId: 't4', content: 'hi', model: 'other' });
assert.match(out.content, /通用规则/);

// Save changes prompt without touching applied state
await mock.context.settings.update('almaPurge.prompt', '改过的规则');
const saved = await mock.tools.get('purge_status').execute({});
assert.equal(saved.promptDirty, true);
await mock.commands.get('alma-purge.save')();
const afterSave = await mock.tools.get('purge_status').execute({});
assert.equal(afterSave.promptDirty, false);
assert.equal(afterSave.injecting, true);

// Rule sets via tool: create / activate / delete
const created = await mock.tools.get('purge_rules').execute({
  action: 'create', name: 'Code Review', prompt: '审查规则',
});
assert.equal(created.created.id, 'code-review');
await mock.tools.get('purge_rules').execute({ action: 'activate', id: 'code-review' });
out = await mock.willSend({ threadId: 't5', content: 'review', model: 'other' });
assert.match(out.content, /审查规则/);
await mock.tools.get('purge_rules').execute({ action: 'delete', id: 'code-review' });

// Repeat-call guard: 4th identical consecutive call is cancelled (limit 3)
let toolOut;
for (let i = 0; i < 4; i++) {
  toolOut = await mock.willExecuteTool({
    tool: 'readFile', args: { path: '/tmp/x' }, context: { threadId: 't1' },
  });
}
assert.equal(toolOut.cancel, true);
// A different call resets the streak
toolOut = await mock.willExecuteTool({
  tool: 'readFile', args: { path: '/tmp/y' }, context: { threadId: 't1' },
});
assert.equal(toolOut.cancel, undefined);

// Export -> import roundtrip (import must not auto-apply)
mock.queueInput(undefined);
const exported = await mock.commands.get('alma-purge.export')();
assert.match(exported, /alma-purge-export/);
mock.queueInput(exported);
const imported = await mock.commands.get('alma-purge.import')();
assert.equal(imported.applied, false);
assert.equal(imported.injecting, false);

// Re-apply then revert restores the pre-apply snapshot
await mock.commands.get('alma-purge.apply')();
const reverted = await mock.commands.get('alma-purge.revert')();
assert.equal(reverted.reverted, true);
assert.equal(reverted.injecting, false);
out = await mock.willSend({ threadId: 't9', content: 'hi', model: 'other' });
assert.equal(out.content, undefined);

// Cleanup (confirmed) wipes state back to defaults
mock.queueConfirm(true);
const cleaned = await mock.commands.get('alma-purge.cleanup')();
assert.equal(cleaned.cleaned, true);
const finalStatus = await mock.tools.get('purge_status').execute({});
assert.equal(finalStatus.ruleSets.length, 1);
assert.equal(finalStatus.stats.injections, 0);

await activation.dispose();
console.log('alma-purge: all tests passed');
