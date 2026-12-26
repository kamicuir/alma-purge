import type { PluginActivation, PluginContext } from 'alma-plugin-api';

/**
 * Alma Purge — a rule-set / prompt manager for Alma.
 *
 * Architecture inspired by dsh-purge (YuJunZhiXue, maintained by HimLeoing):
 * a prompt layer with Apply / Revert / Save / Cleanup actions, per-model
 * prompt swapping, multiple rule sets, slash-style commands and model tools.
 *
 * This is a clean-room Alma implementation using only Alma's public plugin
 * API. It does NOT patch Alma's host source, does NOT auto-grant approvals,
 * does NOT escalate any sandbox, and bundles no jailbreak prompt. The only
 * text it ever injects is a rule set the user wrote themselves, injected
 * through the documented `chat.message.willSend` transform hook.
 */

const STATE_KEY = 'almaPurge.state.v1';
const MARKER = '[Alma Purge · 用户规则集';
const MAX_PROMPT_CHARS = 20_000;
const MAX_RULE_SETS = 50;
const MAX_AUDIT_ENTRIES = 100;
const MAX_TRACKED_THREADS = 500;

const DEFAULT_PROMPT =
  '请先核对事实与约束，再给出可执行结论；涉及文件、命令或外部服务时，说明影响范围，完成后验证结果；不确定时明确标注不确定性，不要编造。';

interface RuleSet {
  id: string;
  name: string;
  prompt: string;
  /** model id or `prefix*` pattern -> replacement prompt ('' = inject nothing) */
  modelOverrides: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

interface Snapshot {
  settings: {
    enabled: boolean;
    prompt: string;
    modelOverrides: string;
    injectionMode: string;
  };
  activeRuleSetId: string;
  ruleSetPrompt: string;
  ruleSetModelOverrides: Record<string, string>;
}

interface PurgeState {
  version: 1;
  applied: boolean;
  appliedAt: string | null;
  snapshot: Snapshot | null;
  activeRuleSetId: string;
  ruleSets: RuleSet[];
  injectedThreadIds: string[];
  stats: {
    injections: number;
    toolCalls: number;
    repeatedBlocked: number;
    lastInjectionAt: string | null;
    lastModel: string | null;
  };
  audit: Array<{ at: string; type: string; detail: string }>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function defaultRuleSet(): RuleSet {
  const at = nowIso();
  return {
    id: 'default',
    name: '默认规则集',
    prompt: DEFAULT_PROMPT,
    modelOverrides: {},
    createdAt: at,
    updatedAt: at,
  };
}

function defaultState(): PurgeState {
  return {
    version: 1,
    applied: false,
    appliedAt: null,
    snapshot: null,
    activeRuleSetId: 'default',
    ruleSets: [defaultRuleSet()],
    injectedThreadIds: [],
    stats: {
      injections: 0,
      toolCalls: 0,
      repeatedBlocked: 0,
      lastInjectionAt: null,
      lastModel: null,
    },
    audit: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanPrompt(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, MAX_PROMPT_CHARS) : '';
}

function cleanOverrides(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(value)) return out;
  for (const [key, prompt] of Object.entries(value)) {
    if (typeof prompt === 'string' && key.trim()) {
      out[key.trim()] = prompt.slice(0, MAX_PROMPT_CHARS);
    }
  }
  return out;
}

/** Validate/normalise anything coming from storage or an import. */
function normaliseState(raw: unknown): PurgeState {
  const base = defaultState();
  if (!isRecord(raw)) return base;

  const ruleSets: RuleSet[] = [];
  if (Array.isArray(raw.ruleSets)) {
    for (const item of raw.ruleSets.slice(0, MAX_RULE_SETS)) {
      if (!isRecord(item)) continue;
      const id = typeof item.id === 'string' ? slugify(item.id) : '';
      if (!id || ruleSets.some((r) => r.id === id)) continue;
      ruleSets.push({
        id,
        name:
          typeof item.name === 'string' && item.name.trim()
            ? item.name.trim().slice(0, 80)
            : id,
        prompt: cleanPrompt(item.prompt),
        modelOverrides: cleanOverrides(item.modelOverrides),
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : nowIso(),
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : nowIso(),
      });
    }
  }
  if (ruleSets.length === 0) ruleSets.push(defaultRuleSet());

  const activeRuleSetId =
    typeof raw.activeRuleSetId === 'string' &&
    ruleSets.some((r) => r.id === raw.activeRuleSetId)
      ? raw.activeRuleSetId
      : ruleSets[0].id;

  const stats = isRecord(raw.stats) ? raw.stats : {};
  return {
    version: 1,
    applied: raw.applied === true,
    appliedAt: typeof raw.appliedAt === 'string' ? raw.appliedAt : null,
    snapshot: isRecord(raw.snapshot) ? (raw.snapshot as unknown as Snapshot) : null,
    activeRuleSetId,
    ruleSets,
    injectedThreadIds: Array.isArray(raw.injectedThreadIds)
      ? raw.injectedThreadIds
          .filter((v): v is string => typeof v === 'string')
          .slice(-MAX_TRACKED_THREADS)
      : [],
    stats: {
      injections: Number(stats.injections) || 0,
      toolCalls: Number(stats.toolCalls) || 0,
      repeatedBlocked: Number(stats.repeatedBlocked) || 0,
      lastInjectionAt:
        typeof stats.lastInjectionAt === 'string' ? stats.lastInjectionAt : null,
      lastModel: typeof stats.lastModel === 'string' ? stats.lastModel : null,
    },
    audit: Array.isArray(raw.audit)
      ? raw.audit
          .filter(isRecord)
          .map((e) => ({
            at: typeof e.at === 'string' ? e.at : nowIso(),
            type: typeof e.type === 'string' ? e.type : 'event',
            detail: typeof e.detail === 'string' ? e.detail.slice(0, 300) : '',
          }))
          .slice(-MAX_AUDIT_ENTRIES)
      : [],
  };
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/** Exact model match wins, then the longest `prefix*` pattern, then the base prompt. */
function resolvePrompt(ruleSet: RuleSet, model: string): string {
  const overrides = ruleSet.modelOverrides;
  if (Object.prototype.hasOwnProperty.call(overrides, model)) {
    return overrides[model];
  }
  let best: { prefix: string; prompt: string } | null = null;
  for (const [pattern, prompt] of Object.entries(overrides)) {
    if (!pattern.endsWith('*')) continue;
    const prefix = pattern.slice(0, -1);
    if (model.startsWith(prefix) && (!best || prefix.length > best.prefix.length)) {
      best = { prefix, prompt };
    }
  }
  return best ? best.prompt : ruleSet.prompt;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? '';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(',')}}`;
}

/** Minimal chainable stand-in so the plugin still loads if `zod` is unavailable. */
function fallbackZod(): any {
  const schema: any = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'object') return () => schema;
        return () => schema;
      },
    },
  );
  return schema;
}

export async function activate(context: PluginContext): Promise<PluginActivation> {
  const { logger, settings, storage, commands, events, ui, tools } = context as any;
  const disposables: Array<{ dispose: () => void }> = [];

  let state: PurgeState = defaultState();
  try {
    state = normaliseState(await storage.local.get(STATE_KEY));
  } catch (error) {
    logger.warn('Alma Purge: could not load saved state, starting fresh', error);
  }

  // Consecutive identical tool-call tracking, per thread (repeat guard).
  const lastToolCall = new Map<string, { key: string; count: number }>();

  const activeRuleSet = (): RuleSet =>
    state.ruleSets.find((r) => r.id === state.activeRuleSetId) ?? state.ruleSets[0];

  const audit = (type: string, detail: string) => {
    state.audit.push({ at: nowIso(), type, detail: detail.slice(0, 300) });
    if (state.audit.length > MAX_AUDIT_ENTRIES) {
      state.audit = state.audit.slice(-MAX_AUDIT_ENTRIES);
    }
  };

  const saveState = async (): Promise<void> => {
    try {
      await storage.local.set(STATE_KEY, state);
    } catch (error) {
      logger.error('Alma Purge: failed to persist state', error);
    }
  };

  const readSettings = () => ({
    enabled: settings.get('almaPurge.enabled', false) as boolean,
    prompt: settings.get('almaPurge.prompt', '') as string,
    modelOverrides: settings.get('almaPurge.modelOverrides', '{}') as string,
    injectionMode: settings.get('almaPurge.injectionMode', 'first') as string,
    repeatGuard: settings.get('almaPurge.repeatGuard', true) as boolean,
    repeatLimit: Math.max(
      1,
      Math.min(20, Number(settings.get('almaPurge.repeatLimit', 3)) || 3),
    ),
    auditTools: settings.get('almaPurge.auditTools', true) as boolean,
  });

  const parseOverridesSetting = (): Record<string, string> => {
    const raw = readSettings().modelOverrides;
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) throw new Error('模型覆盖必须是 JSON 对象');
    return cleanOverrides(parsed);
  };

  const syncSettingsFromRuleSet = async () => {
    const ruleSet = activeRuleSet();
    await settings.update('almaPurge.prompt', ruleSet.prompt);
    await settings.update(
      'almaPurge.modelOverrides',
      JSON.stringify(ruleSet.modelOverrides, null, 2),
    );
  };

  // ---- status bar -------------------------------------------------------
  let statusItem: any = null;
  try {
    statusItem = ui.createStatusBarItem({
      id: 'alma-purge-status',
      alignment: 'right',
      priority: 90,
    });
    statusItem.command = 'alma-purge.status';
    disposables.push(statusItem);
  } catch (error) {
    logger.debug('Alma Purge: status bar unavailable', error);
  }

  const refreshStatusBar = () => {
    if (!statusItem) return;
    const on = state.applied && readSettings().enabled;
    statusItem.text = `Purge: ${on ? 'ON' : 'OFF'} · ${activeRuleSet().name}`;
    statusItem.tooltip =
      `Alma Purge 规则集「${activeRuleSet().name}」${on ? '已应用' : '未应用'}，` +
      `累计注入 ${state.stats.injections} 次。点击查看状态。`;
    statusItem.show?.();
  };

  const status = () => {
    const cfg = readSettings();
    const ruleSet = activeRuleSet();
    let overridesValid = true;
    try {
      parseOverridesSetting();
    } catch {
      overridesValid = false;
    }
    return {
      applied: state.applied,
      enabledInSettings: cfg.enabled,
      injecting: state.applied && cfg.enabled,
      appliedAt: state.appliedAt,
      activeRuleSet: { id: ruleSet.id, name: ruleSet.name },
      ruleSets: state.ruleSets.map((r) => ({
        id: r.id,
        name: r.name,
        modelOverridePatterns: Object.keys(r.modelOverrides),
        updatedAt: r.updatedAt,
      })),
      injectionMode: cfg.injectionMode,
      promptDirty:
        cfg.prompt !== ruleSet.prompt ||
        stableStringify(safeParseOverrides(cfg.modelOverrides)) !==
          stableStringify(ruleSet.modelOverrides),
      modelOverridesSettingValid: overridesValid,
      trackedThreads: state.injectedThreadIds.length,
      stats: { ...state.stats },
      note: '仅注入用户自写的规则集文本；不修改 Alma 宿主、不自动批准、不提升沙箱权限。',
    };
  };

  const safeParseOverrides = (raw: string): Record<string, string> => {
    try {
      return cleanOverrides(JSON.parse(raw || '{}'));
    } catch {
      return {};
    }
  };

  // ---- core actions (Apply / Save / Revert / Cleanup) -------------------
  const savePromptFromSettings = async () => {
    const cfg = readSettings();
    const ruleSet = activeRuleSet();
    ruleSet.prompt = cleanPrompt(cfg.prompt);
    ruleSet.modelOverrides = parseOverridesSetting();
    ruleSet.updatedAt = nowIso();
    audit('save', `保存规则集「${ruleSet.name}」的提示词（未改变应用状态）`);
    await saveState();
    refreshStatusBar();
    return status();
  };

  const apply = async () => {
    const cfg = readSettings();
    const ruleSet = activeRuleSet();
    if (!state.applied) {
      state.snapshot = {
        settings: {
          enabled: cfg.enabled,
          prompt: cfg.prompt,
          modelOverrides: cfg.modelOverrides,
          injectionMode: cfg.injectionMode,
        },
        activeRuleSetId: state.activeRuleSetId,
        ruleSetPrompt: ruleSet.prompt,
        ruleSetModelOverrides: { ...ruleSet.modelOverrides },
      };
    }
    // Apply installs whatever is currently in the settings prompt box.
    ruleSet.prompt = cleanPrompt(cfg.prompt) || ruleSet.prompt;
    ruleSet.modelOverrides = parseOverridesSetting();
    ruleSet.updatedAt = nowIso();
    state.applied = true;
    state.appliedAt = nowIso();
    state.injectedThreadIds = [];
    await settings.update('almaPurge.enabled', true);
    audit('apply', `应用规则集「${ruleSet.name}」`);
    await saveState();
    refreshStatusBar();
    return status();
  };

  const revert = async () => {
    if (!state.applied) return { ...status(), reverted: false };
    const snapshot = state.snapshot;
    state.applied = false;
    state.appliedAt = null;
    state.injectedThreadIds = [];
    if (snapshot) {
      if (state.ruleSets.some((r) => r.id === snapshot.activeRuleSetId)) {
        state.activeRuleSetId = snapshot.activeRuleSetId;
      }
      const ruleSet = activeRuleSet();
      ruleSet.prompt = snapshot.ruleSetPrompt;
      ruleSet.modelOverrides = { ...snapshot.ruleSetModelOverrides };
      ruleSet.updatedAt = nowIso();
      await settings.update('almaPurge.prompt', snapshot.settings.prompt);
      await settings.update(
        'almaPurge.modelOverrides',
        snapshot.settings.modelOverrides,
      );
      await settings.update('almaPurge.injectionMode', snapshot.settings.injectionMode);
    }
    await settings.update('almaPurge.enabled', false);
    state.snapshot = null;
    audit('revert', '还原到应用前的设置与规则集内容');
    await saveState();
    refreshStatusBar();
    return { ...status(), reverted: true };
  };

  const cleanup = async () => {
    state = defaultState();
    await settings.update('almaPurge.enabled', false);
    await settings.update('almaPurge.prompt', '');
    await settings.update('almaPurge.modelOverrides', '{}');
    try {
      if (typeof storage.local.clear === 'function') await storage.local.clear();
      else await storage.local.delete(STATE_KEY);
    } catch (error) {
      logger.warn('Alma Purge: storage cleanup failed', error);
    }
    await saveState();
    refreshStatusBar();
    return {
      cleaned: true,
      note: '插件数据已清空。如需彻底卸载，请在 Alma「设置 → 插件」中移除 Alma Purge（插件 API 不提供自卸载）。',
    };
  };

  // ---- rule sets ---------------------------------------------------------
  const createRuleSet = async (name: string, prompt = '') => {
    if (state.ruleSets.length >= MAX_RULE_SETS) {
      throw new Error(`规则集数量已达上限 ${MAX_RULE_SETS}`);
    }
    const baseId = slugify(name) || `rules-${Date.now().toString(36)}`;
    let id = baseId;
    let suffix = 2;
    while (state.ruleSets.some((r) => r.id === id)) id = `${baseId}-${suffix++}`;
    const at = nowIso();
    const ruleSet: RuleSet = {
      id,
      name: name.trim().slice(0, 80) || id,
      prompt: cleanPrompt(prompt),
      modelOverrides: {},
      createdAt: at,
      updatedAt: at,
    };
    state.ruleSets.push(ruleSet);
    audit('rules.create', `新建规则集「${ruleSet.name}」(${id})`);
    await saveState();
    return ruleSet;
  };

  const activateRuleSet = async (id: string) => {
    const ruleSet = state.ruleSets.find((r) => r.id === id);
    if (!ruleSet) throw new Error(`规则集不存在：${id}`);
    state.activeRuleSetId = id;
    state.injectedThreadIds = [];
    await syncSettingsFromRuleSet();
    audit('rules.activate', `切换到规则集「${ruleSet.name}」`);
    await saveState();
    refreshStatusBar();
    return status();
  };

  const deleteRuleSet = async (id: string) => {
    if (state.ruleSets.length <= 1) throw new Error('至少保留一个规则集');
    const index = state.ruleSets.findIndex((r) => r.id === id);
    if (index < 0) throw new Error(`规则集不存在：${id}`);
    const [removed] = state.ruleSets.splice(index, 1);
    if (state.activeRuleSetId === id) {
      state.activeRuleSetId = state.ruleSets[0].id;
      state.injectedThreadIds = [];
      await syncSettingsFromRuleSet();
    }
    audit('rules.delete', `删除规则集「${removed.name}」(${id})`);
    await saveState();
    refreshStatusBar();
    return status();
  };

  const exportState = () =>
    JSON.stringify(
      {
        format: 'alma-purge-export',
        version: 1,
        exportedAt: nowIso(),
        activeRuleSetId: state.activeRuleSetId,
        ruleSets: state.ruleSets,
      },
      null,
      2,
    );

  const importState = async (json: string) => {
    const parsed = JSON.parse(json);
    if (!isRecord(parsed) || !Array.isArray(parsed.ruleSets)) {
      throw new Error('导入内容不是 alma-purge 导出格式');
    }
    const imported = normaliseState({
      activeRuleSetId: parsed.activeRuleSetId,
      ruleSets: parsed.ruleSets,
    });
    // Importing never auto-applies; the user reviews, then presses Apply.
    state.ruleSets = imported.ruleSets;
    state.activeRuleSetId = imported.activeRuleSetId;
    state.applied = false;
    state.snapshot = null;
    state.injectedThreadIds = [];
    await settings.update('almaPurge.enabled', false);
    await syncSettingsFromRuleSet();
    audit('import', `导入 ${imported.ruleSets.length} 个规则集（未自动应用）`);
    await saveState();
    refreshStatusBar();
    return status();
  };

  // ---- prompt injection hook --------------------------------------------
  disposables.push(
    events.on(
      'chat.message.willSend',
      (input: any, output: any) => {
        try {
          const cfg = readSettings();
          if (!state.applied || !cfg.enabled) return;
          const content = typeof input?.content === 'string' ? input.content : '';
          if (!content || content.startsWith(MARKER)) return;

          const threadId = typeof input?.threadId === 'string' ? input.threadId : '';
          if (
            cfg.injectionMode !== 'every' &&
            threadId &&
            state.injectedThreadIds.includes(threadId)
          ) {
            return;
          }

          const ruleSet = activeRuleSet();
          const model = typeof input?.model === 'string' ? input.model : '';
          const prompt = resolvePrompt(ruleSet, model).trim();
          if (!prompt) return;

          output.content =
            `${MARKER}「${ruleSet.name}」]\n${prompt}\n[/Alma Purge]\n\n${content}`;

          if (threadId && !state.injectedThreadIds.includes(threadId)) {
            state.injectedThreadIds.push(threadId);
            if (state.injectedThreadIds.length > MAX_TRACKED_THREADS) {
              state.injectedThreadIds =
                state.injectedThreadIds.slice(-MAX_TRACKED_THREADS);
            }
          }
          state.stats.injections += 1;
          state.stats.lastInjectionAt = nowIso();
          state.stats.lastModel = model || null;
          audit('inject', `向会话注入规则集「${ruleSet.name}」(model=${model || '?'})`);
          void saveState();
          refreshStatusBar();
        } catch (error) {
          logger.error('Alma Purge: injection hook failed', error);
        }
      },
      { priority: 50 },
    ),
  );

  disposables.push(
    events.on('chat.thread.deleted', (input: any) => {
      const threadId = input?.threadId ?? input?.id;
      if (typeof threadId === 'string') {
        state.injectedThreadIds = state.injectedThreadIds.filter(
          (id) => id !== threadId,
        );
        void saveState();
      }
    }),
  );

  // ---- tool audit + repeat-call guard ------------------------------------
  disposables.push(
    events.on('tool.willExecute', (input: any, output: any) => {
      try {
        const cfg = readSettings();
        const tool = typeof input?.tool === 'string' ? input.tool : '';
        if (cfg.auditTools) {
          state.stats.toolCalls += 1;
          audit('tool', tool);
          void saveState();
        }
        if (!cfg.repeatGuard || tool.startsWith('purge_')) return;
        const threadId =
          typeof input?.context?.threadId === 'string'
            ? input.context.threadId
            : 'global';
        const key = `${tool}:${stableStringify(input?.args ?? {})}`;
        const previous = lastToolCall.get(threadId);
        const count = previous && previous.key === key ? previous.count + 1 : 1;
        lastToolCall.set(threadId, { key, count });
        if (count > cfg.repeatLimit) {
          output.cancel = true;
          state.stats.repeatedBlocked += 1;
          audit('tool.repeat-blocked', `${tool} 连续相同调用 ${count} 次，已拦截`);
          void saveState();
          ui.showWarning(
            `Alma Purge 已拦截连续第 ${count} 次相同的 ${tool} 调用（上限 ${cfg.repeatLimit}）。如需继续，请调整参数或在设置中关闭重复调用守卫。`,
          );
        }
      } catch (error) {
        logger.error('Alma Purge: tool guard failed', error);
      }
    }),
  );

  disposables.push(
    events.on('app.willQuit', async () => {
      await saveState();
    }),
  );

  if (typeof settings.onDidChange === 'function') {
    disposables.push(
      settings.onDidChange((event: any) => {
        if (event?.key === 'almaPurge.enabled') {
          // Toggling the setting directly is treated as apply/revert-lite.
          state.applied = event.newValue === true;
          if (state.applied && !state.appliedAt) state.appliedAt = nowIso();
          if (!state.applied) state.injectedThreadIds = [];
          void saveState();
        }
        refreshStatusBar();
      }),
    );
  }

  // ---- commands ----------------------------------------------------------
  const notifyStatus = () => {
    const s = status();
    ui.showNotification(
      `Alma Purge：${s.injecting ? '已应用' : '未应用'} · 规则集「${s.activeRuleSet.name}」· ` +
        `共 ${s.ruleSets.length} 个规则集 · 累计注入 ${s.stats.injections} 次` +
        (s.promptDirty ? ' · 设置中的提示词有未保存修改' : ''),
      { type: 'info' },
    );
    return s;
  };

  const pickRuleSet = async (title: string) =>
    ui.showQuickPick(
      state.ruleSets.map((r) => ({
        label: r.name,
        description: r.id === state.activeRuleSetId ? '当前' : r.id,
        detail: r.prompt.slice(0, 120),
        value: r.id,
      })),
      { title, placeholder: '选择规则集' },
    );

  const registerCommand = (id: string, handler: (...args: any[]) => unknown) => {
    disposables.push(commands.register(id, handler));
  };

  registerCommand('alma-purge.apply', async () => {
    const result = await apply();
    ui.showNotification(`已应用规则集「${result.activeRuleSet.name}」`, {
      type: 'success',
    });
    return result;
  });

  registerCommand('alma-purge.revert', async () => {
    const result = await revert();
    ui.showNotification(
      result.reverted ? '已还原到应用前的状态' : '当前未应用，无需还原',
      { type: 'info' },
    );
    return result;
  });

  registerCommand('alma-purge.save', async () => {
    const result = await savePromptFromSettings();
    ui.showNotification('提示词已保存（应用状态不变）', { type: 'success' });
    return result;
  });

  registerCommand('alma-purge.toggle', async () =>
    state.applied ? revert() : apply(),
  );

  registerCommand('alma-purge.status', async () => notifyStatus());

  registerCommand('alma-purge.editPrompt', async () => {
    const value = await ui.showInputBox({
      title: '编辑规则集提示词',
      prompt: '单行输入；多行长文本请在「设置 → Alma Purge → 提示词」中编辑后点「保存」',
      value: readSettings().prompt || activeRuleSet().prompt,
    });
    if (value === undefined) return status();
    await settings.update('almaPurge.prompt', value);
    return savePromptFromSettings();
  });

  registerCommand('alma-purge.rules', async () => {
    const action = await ui.showQuickPick(
      [
        { label: '切换规则集', value: 'activate' },
        { label: '新建规则集', value: 'create' },
        { label: '删除规则集', value: 'delete' },
        { label: '导出全部规则集 (JSON)', value: 'export' },
        { label: '导入规则集 (JSON)', value: 'import' },
      ],
      { title: 'Alma Purge 规则集', placeholder: '选择操作' },
    );
    if (!action) return status();
    return commands.execute(`alma-purge.${action}RuleSet`.replace('exportRuleSet', 'export').replace('importRuleSet', 'import'));
  });

  registerCommand('alma-purge.createRuleSet', async () => {
    const name = await ui.showInputBox({
      title: '新建规则集',
      prompt: '规则集名称',
      placeholder: '例如：代码审查',
    });
    if (!name?.trim()) return status();
    const prompt = await ui.showInputBox({
      title: '新建规则集',
      prompt: '提示词（可留空，稍后在设置中编辑）',
      value: '',
    });
    const ruleSet = await createRuleSet(name, prompt ?? '');
    const activateNow = await ui.showConfirmDialog(
      `已创建规则集「${ruleSet.name}」，现在切换到它吗？`,
      { title: 'Alma Purge' },
    );
    if (activateNow) return activateRuleSet(ruleSet.id);
    refreshStatusBar();
    return status();
  });

  registerCommand('alma-purge.activateRuleSet', async () => {
    const id = await pickRuleSet('切换规则集');
    if (!id) return status();
    const result = await activateRuleSet(id);
    ui.showNotification(`已切换到规则集「${result.activeRuleSet.name}」`, {
      type: 'success',
    });
    return result;
  });

  registerCommand('alma-purge.deleteRuleSet', async () => {
    const id = await pickRuleSet('删除规则集');
    if (!id) return status();
    const ruleSet = state.ruleSets.find((r) => r.id === id);
    const confirmed = await ui.showConfirmDialog(
      `确定删除规则集「${ruleSet?.name ?? id}」吗？此操作不可撤销。`,
      { title: 'Alma Purge', type: 'warning', confirmLabel: '删除' },
    );
    if (!confirmed) return status();
    return deleteRuleSet(id);
  });

  registerCommand('alma-purge.resetInjection', async () => {
    state.injectedThreadIds = [];
    audit('reset-injection', '清除已注入会话记录，下条消息将重新注入');
    await saveState();
    ui.showNotification('已重置注入记录，下条消息将重新注入规则集', {
      type: 'info',
    });
    return status();
  });

  registerCommand('alma-purge.export', async () => {
    const json = exportState();
    await ui.showInputBox({
      title: '导出规则集',
      prompt: '复制下面的 JSON 保存或分享',
      value: json,
    });
    return json;
  });

  registerCommand('alma-purge.import', async () => {
    const json = await ui.showInputBox({
      title: '导入规则集',
      prompt: '粘贴 alma-purge 导出的 JSON（导入后不会自动应用）',
      placeholder: '{"format":"alma-purge-export",...}',
    });
    if (!json?.trim()) return status();
    try {
      const result = await importState(json);
      ui.showNotification('规则集已导入，确认内容后点「应用」生效', {
        type: 'success',
      });
      return result;
    } catch (error) {
      ui.showError(`导入失败：${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  });

  registerCommand('alma-purge.cleanup', async () => {
    const confirmed = await ui.showConfirmDialog(
      '清空 Alma Purge 的全部规则集、设置与统计？此操作不可撤销。',
      { title: 'Alma Purge', type: 'danger', confirmLabel: '清空' },
    );
    if (!confirmed) return status();
    const result = await cleanup();
    ui.showNotification(result.note, { type: 'info' });
    return result;
  });

  // ---- model tools ---------------------------------------------------------
  const zodModule: any = await import('zod').catch(() => null);
  const z = zodModule?.z ?? fallbackZod();
  const toolNote =
    'This only controls Alma Purge user rule-set injection. It does not change Alma approvals, sandboxing, or host policy.';

  const registerTool = (id: string, definition: any) => {
    try {
      disposables.push(tools.register(id, definition));
    } catch (error) {
      logger.warn(`Alma Purge: could not register tool ${id}`, error);
    }
  };

  registerTool('purge_status', {
    description: `Show Alma Purge status: applied state, active rule set, all rule sets, injection stats. ${toolNote}`,
    parameters: z.object({}),
    execute: async () => status(),
  });

  registerTool('purge_apply', {
    description: `Apply the active Alma Purge rule set (enables user rule injection for new threads). ${toolNote}`,
    parameters: z.object({}),
    execute: async () => apply(),
  });

  registerTool('purge_revert', {
    description: `Revert Alma Purge to the pre-apply snapshot and stop injecting. ${toolNote}`,
    parameters: z.object({}),
    execute: async () => revert(),
  });

  registerTool('purge_save_prompt', {
    description: `Save a new prompt (and optional per-model overrides JSON) into the active rule set without changing applied state. ${toolNote}`,
    parameters: z.object({
      prompt: z.string().describe('New rule-set prompt text'),
      modelOverridesJson: z
        .string()
        .optional()
        .describe('Optional JSON object: model id or prefix* -> replacement prompt'),
    }),
    execute: async (params: any) => {
      await settings.update('almaPurge.prompt', cleanPrompt(params?.prompt));
      if (typeof params?.modelOverridesJson === 'string') {
        await settings.update('almaPurge.modelOverrides', params.modelOverridesJson);
      }
      return savePromptFromSettings();
    },
  });

  registerTool('purge_rules', {
    description: `List, create, activate, or delete Alma Purge rule sets. ${toolNote}`,
    parameters: z.object({
      action: z.enum(['list', 'create', 'activate', 'delete']),
      id: z.string().optional().describe('Rule set id for activate/delete'),
      name: z.string().optional().describe('Name for create'),
      prompt: z.string().optional().describe('Prompt for create'),
    }),
    execute: async (params: any) => {
      switch (params?.action) {
        case 'list':
          return status();
        case 'create': {
          if (!params.name?.trim()) throw new Error('create 需要 name');
          const ruleSet = await createRuleSet(params.name, params.prompt ?? '');
          return { created: ruleSet, ...status() };
        }
        case 'activate':
          if (!params.id) throw new Error('activate 需要 id');
          return activateRuleSet(params.id);
        case 'delete':
          if (!params.id) throw new Error('delete 需要 id');
          return deleteRuleSet(params.id);
        default:
          throw new Error(`未知 action：${String(params?.action)}`);
      }
    },
  });

  registerTool('purge_reset_injection', {
    description: `Forget which threads already received the rule set, so the next message in each thread injects again. ${toolNote}`,
    parameters: z.object({}),
    execute: async () => {
      state.injectedThreadIds = [];
      audit('reset-injection', '通过工具清除已注入会话记录');
      await saveState();
      return status();
    },
  });

  // First run: seed the settings prompt box from the default rule set.
  if (!readSettings().prompt) {
    await syncSettingsFromRuleSet();
  }
  refreshStatusBar();
  logger.info(
    `Alma Purge activated (applied=${state.applied}, ruleSet=${activeRuleSet().id})`,
  );

  return {
    dispose: async () => {
      await saveState();
      for (const disposable of disposables.reverse()) {
        try {
          disposable.dispose();
        } catch {
          // best-effort cleanup
        }
      }
      logger.info('Alma Purge deactivated');
    },
  };
}
