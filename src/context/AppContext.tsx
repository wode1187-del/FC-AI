import { createContext, useContext, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { scopedStorage, logger } from '@lark-apaas/client-toolkit-lite';
import { toast } from 'sonner';
import { removeBackgroundLocal } from '@/lib/removeBg';
import type { IProject, ITask, IApiConfig, IModel, IPreset, ITextOptimizeConfig, IGenerateResult } from '@/data/models';
import { getFeatureTemplate, isVideoModel, VIDEO_MODELS, getVideoDurationLimit } from '@/data/featureTemplates';
import type { IFeatureTemplate } from '@/data/featureTemplates';
import {
  MOCK_PROJECTS,
  MOCK_TASKS,
  MOCK_PRESETS,
  MOCK_MODELS,
  MOCK_API_CONFIGS,
  MODEL_RESOLUTIONS,
  MODEL_QUALITIES,
  MODEL_BACKGROUNDS,
} from '@/data/models';
import {
  parseSizeFromRatio,
  getRealModelId,
  matchModelPresetKey,
  extractModelsFromResponse,
  extractPaginationInfo,
  extractModelInfo,
  matchPresetKeyForModel,
} from '@/lib/api/modelUtils';
import {
  STANDARD_SIZES,
  findClosestStandardSize,
  buildBodyVariants,
  parseErrorDetail,
  isInvalidRequestError,
} from '@/lib/api/requestUtils';
import {
  compressImage,
  fileToBase64,
  getMaskFile,
  maskDataUrlToFile,
  maskDataUrlToOpenAIFile,
  getImageNaturalSize,
  resizeMaskFile,
  imageUrlToBlob,
  composeTwoImagesToSingle,
} from '@/lib/api/imageUtils';
import {
  getRemoteConfigBaseUrl,
  isRemoteConfigEnabled,
  pullRemoteConfig,
  pushRemoteConfig,
  remoteHasMeaningfulData,
  CONFIG_BUNDLE_APP_ID,
} from '@/lib/remoteConfig';
import type { RemoteConfigPayload, RemoteSyncState, ConfigBundle } from '@/lib/remoteConfig';
import { getCloudRecolorConfigs, saveCloudRecolorConfigs } from '@/lib/cloudRecolor';
import type { CloudRecolorConfig } from '@/lib/cloudRecolor';

// Storage keys

// ---- Persistence helpers ----
function safeParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    logger.warn('storage parse failed, fallback to default:', String(e));
    return fallback;
  }
}

/**
 * 仅修正 gpt-image 2.5 / 2.6 缓存模型的档位参数。
 * 目的：模型库/生效模型曾把 2.5-flare、2.6-sunburst 等变体误存成 gpt-image-2 的 3 档质量，
 * 导致选中后加载不出对应参数；这里按 id 重新解析并回填。
 * 其他模型一律原样返回，不做任何改动。
 */
function healGptImageHighTierParams(m: IModel): IModel {
  if (!m || !m.id) return m;
  const key = matchModelPresetKey(m.id);
  const isHighTier = key === 'gpt-image-2.6-flare' || key === 'gpt-image-2.6-sunburst'
    || key === 'gpt-image-2.5-flare' || key === 'gpt-image-2.5-sunburst';
  if (!isHighTier) return m;
  const res = MODEL_RESOLUTIONS[key!];
  const qua = MODEL_QUALITIES[key!];
  if ((!res || res.length === 0) && (!qua || qua.length === 0)) return m;
  if (m.resolutions?.length === res?.length && m.qualities?.length === qua?.length) return m;
  return {
    ...m,
    resolutions: res && res.length > 0 ? res : m.resolutions,
    qualities: qua && qua.length > 0 ? qua : m.qualities,
  };
}

/**
 * 清理任务中已失效的 blob URL 图片
 * - blob URL 只在当前会话有效，页面刷新后失效
 * - 从 localStorage 恢复数据时过滤掉这些失效引用，避免资源加载报错
 */
function sanitizeBlobUrls(tasks: ITask[]): ITask[] {
  return tasks.map((t) => ({
    ...t,
    referenceImages: t.referenceImages.filter((img) => {
      if (!img.url) return false;
      // data URL 和 http(s) URL 跨会话仍然有效，保留
      if (img.url.startsWith('data:') || img.url.startsWith('http')) return true;
      // blob URL 刷新后失效，丢弃
      if (img.url.startsWith('blob:')) return false;
      return true;
    }),
    results: t.results.filter((r) => {
      if (!r.url) return false;
      if (r.url.startsWith('data:') || r.url.startsWith('http')) return true;
      if (r.url.startsWith('blob:')) return false;
      return true;
    }),
  }));
}

function safeSetItem(key: string, value: unknown) {
  try {
    scopedStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    logger.error('storage save failed:', String(e));
  }
}

/**
 * 合并已保存的 apiConfigs 与默认配置：
 * - 已存在 id 的配置保留用户值（baseUrl / apiKey / status 等）
 * - 默认配置里新增的 id 自动补齐（避免后续新增 API 类型时老用户为空）
 * - 保证顺序与默认配置一致
 */
function mergeApiConfigs(saved: IApiConfig[] | undefined | null, defaults: IApiConfig[]): IApiConfig[] {
  if (!saved || !Array.isArray(saved) || saved.length === 0) return defaults;
  const savedMap = new Map(saved.map((c) => [c.id, c]));
  return defaults.map((def) => {
    const s = savedMap.get(def.id);
    if (!s) return def;
    // 只合并字段，不替换整个对象，保证默认配置新增字段也能落地
    return {
      ...def,
      baseUrl: typeof s.baseUrl === 'string' ? s.baseUrl : def.baseUrl,
      apiKey: typeof s.apiKey === 'string' ? s.apiKey : def.apiKey,
      status: typeof s.status === 'string' ? s.status : def.status,
      errorMsg: s.errorMsg ?? def.errorMsg,
      verifiedAt: s.verifiedAt ?? def.verifiedAt,
      isSecondary: s.isSecondary ?? def.isSecondary,
    };
  });
}
/**
 * 从 NAS 拉回 apiConfigs：
 * - 远端条目字段全量保留（含图生图策略缓存、imageEditMode 等）
 * - 远端缺的默认 id 用默认值补齐
 * - 远端有、默认没有的条目（用户新增的）追加到末尾
 */
function mergeRemoteApiConfigs(remote: IApiConfig[] | undefined | null, defaults: IApiConfig[]): IApiConfig[] {
  if (!remote || !Array.isArray(remote) || remote.length === 0) return defaults;
  const remoteMap = new Map<string, IApiConfig>();
  remote.forEach((c) => { if (c && c.id) remoteMap.set(c.id, c); });
  const merged = defaults.map((def) => {
    const r = remoteMap.get(def.id);
    return r ? { ...def, ...r } : def;
  });
  remote.forEach((c) => {
    if (c && c.id && !defaults.some((d) => d.id === c.id)) merged.push(c);
  });
  return merged;
}

const KEY_PROJECTS = 'fc_ai_projects';const KEY_TASKS = 'fc_ai_tasks';
const KEY_ACTIVE_MODELS = 'fc_ai_active_models';
const KEY_API_CONFIGS = 'fc_ai_api_configs';
const KEY_PRESETS = 'fc_ai_presets';
const KEY_CURRENT_PROJECT_ID = 'fc_ai_current_project_id';
const KEY_TEXT_OPTIMIZE_CONFIG = 'fc_ai_text_optimize_config';

const DEFAULT_TEXT_OPTIMIZE_CONFIG: ITextOptimizeConfig = {
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  customModels: [],
  loadedModels: [],
};

interface TaskStats {
  total: number;
  queued: number;
  completed: number;
  failed: number;
}

interface AppContextType {
  // Projects
  projects: IProject[];
  currentProjectId: string;
  currentProject: IProject | undefined;
  setCurrentProjectId: (id: string) => void;
  addProject: (name: string) => void;
  renameProject: (id: string, name: string) => void;
  deleteProject: (id: string) => void;
  duplicateProject: (id: string) => void;
  toggleShareProject: (id: string) => void;

  // Tasks
  projectTasks: ITask[];
  tasks: ITask[];
  taskStats: TaskStats;
  addTask: (params?: Partial<ITask>) => string;
  removeTask: (taskId: string) => void;
  updateTask: (taskId: string, updates: Partial<ITask>) => void;
  applyParamsToAll: (params: Partial<ITask>) => void;
  generateTask: (taskId: string, append?: boolean) => Promise<void>;
  batchGenerate: (startIndex: number, endIndex: number, concurrency: number) => Promise<void>;
  selectedTaskId: string | null;
  setSelectedTaskId: (id: string | null) => void;

  // 左侧栏当前参数（新增任务时默认使用）
  newTaskParams: Partial<ITask>;
  setNewTaskParams: (params: Partial<ITask>) => void;
  markResultDownloaded: (taskId: string, resultId: string, format: 'jpg' | 'png') => void;

  // Models
  activeModels: IModel[];
  allModels: IModel[];
  setActiveModels: (models: IModel[]) => void;
  addCustomModel: (apiId: string, modelId: string, modelName?: string) => void;
  getResolutionsForModel: (modelId: string) => string[];
  getQualitiesForModel: (modelId: string) => string[];
    getBackgroundsForModel: (modelId: string) => string[];

  // API Configs
  apiConfigs: IApiConfig[];
  updateApiConfig: (id: string, updates: Partial<IApiConfig>) => void;
  verifyApiConfig: (id: string) => Promise<boolean>;

  // Presets
  presets: IPreset[];
  applyPreset: (presetId: string) => Partial<ITask> | null;
  savePreset: (name: string, params: Partial<ITask> & { prompt: string; negativePrompt?: string }) => void;
  duplicatePreset: (presetId: string) => void;

  // Text Optimize Config（提示词优化 API，独立于图片模型）
  textOptimizeConfig: ITextOptimizeConfig;
  updateTextOptimizeConfig: (updates: Partial<ITextOptimizeConfig>) => void;
  addTextOptimizeModel: (modelName: string) => void;
  removeTextOptimizeModel: (modelName: string) => void;
  loadTextOptimizeModels: () => Promise<boolean>;

  // 视频生成（可灵 / 即梦 Seedance）
  generateVideoTask: (taskId: string) => Promise<void>;
  // 一键应用功能模板（预置提示词 + 推荐模型 + 参数）
  applyFeature: (featureId: string) => IFeatureTemplate | null;

  // NAS 配置同步（把 API 配置存到 NAS，换电脑自动拉回）
  remoteSync: {
    enabled: boolean;
    state: RemoteSyncState;
    url: string;
    lastSyncAt: number | null;
    error: string;
    pushNow: () => Promise<boolean>;
    pullNow: () => Promise<void>;
  };

  // 配置导入 / 导出（API + 模型 + 预设，含明文 Key）
  exportConfigBundle: () => ConfigBundle;
  importConfigBundle: (input: unknown) => { applied: string[]; skipped: string[] };
}

const AppContext = createContext<AppContextType | null>(null);

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within AppProvider');
  return ctx;
}

// 错误分类：把原始错误串归类为可读文案 + 修复建议（②）
function classifyError(raw: string): { label: string; advice: string } {
  const s = raw.toLowerCase();
  if (/\b401\b/.test(s) || s.includes('unauthorized') || s.includes('invalid api key') || s.includes('鉴权失败')) {
    return { label: '鉴权失败', advice: 'API 密钥无效或已过期：请到「API接口」页更换密钥并重新验证' };
  }
  if (/\b403\b/.test(s) || s.includes('forbidden') || s.includes('not allowed')) {
    return { label: '无权限 / 额度不足', advice: '该模型可能不在当前账号/套餐内，或额度不足：请检查账号权限或切换模型' };
  }
  if (/\b429\b/.test(s) || s.includes('rate limit') || s.includes('too many requests') || s.includes('请求过于频繁')) {
    return { label: '请求过频（限流）', advice: '请稍等 1-2 分钟再重试，避免连续多次生成触发上游限流' };
  }
  if (/\b451\b/.test(s) || s.includes('content_policy') || s.includes('content policy') || s.includes('safety')) {
    return { label: '内容触发安全审核', advice: '请简化/调整提示词，避免敏感描述后重试' };
  }
  if (/\bhttp 5\d\d\b/.test(s) || s.includes('503') || s.includes('502') || s.includes('500') || s.includes('无可用渠道') || s.includes('no available')) {
    return { label: '上游渠道暂不可用', advice: '请稍后重试；若持续，请到「API接口」页切换渠道或模型' };
  }
  if (s.includes('超时') || s.includes('timeout') || s.includes('abort')) {
    return { label: '请求超时', advice: '大图/高质量生成耗时较长，API 可能仍在后台处理（或已扣费）。可降低分辨率/质量后重试，或稍后在 API 后台查看' };
  }
  if (s.includes('网络错误') || s.includes('cors') || s.includes('failed to fetch') || s.includes('network')) {
    return { label: '网络 / CORS 问题', advice: '检查 API 地址是否正确，或使用代理/服务端转发，或让 API 服务开启 CORS' };
  }
  if (s.includes('未找到可用')) {
    return { label: '未配置 API', advice: '请先在「API接口」页配置并验证对应模型接口' };
  }
  return { label: '生成失败', advice: '请检查 API 配置与网络；若持续出现，请提供原始错误信息反馈' };
}

// 查询任务状态时网络抖动自动重试（⑧）
async function fetchJsonWithRetry(fn: () => Promise<Response>, retries = 3): Promise<{ ok: boolean; json: any }> {
  let last: unknown = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fn();
      return { ok: r.ok, json: await r.json().catch(() => ({})) };
    } catch (e) {
      last = e;
      if (i < retries) await new Promise(r => setTimeout(r, 1200));
    }
  }
  throw last;
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  // ---- State ----
  const [projects, setProjects] = useState<IProject[]>(() => safeParse(scopedStorage.getItem(KEY_PROJECTS), MOCK_PROJECTS));

  const [currentProjectId, setCurrentProjectIdState] = useState<string>(() => {
    const saved = scopedStorage.getItem(KEY_CURRENT_PROJECT_ID);
    return saved || MOCK_PROJECTS[0]?.id || '';
  });

  const [tasks, setTasks] = useState<ITask[]>(() => {
    const saved = scopedStorage.getItem(KEY_TASKS);
    if (saved) {
      const parsed = safeParse<ITask[]>(saved, []);
      return sanitizeBlobUrls(parsed);
    }
    return MOCK_TASKS.filter(t => t.projectId === MOCK_PROJECTS[0]?.id);
  });

  const [apiConfigs, setApiConfigsState] = useState<IApiConfig[]>(() => {
    const saved = scopedStorage.getItem(KEY_API_CONFIGS);
    const parsed = saved ? safeParse<IApiConfig[]>(saved, []) : null;
    return mergeApiConfigs(parsed, MOCK_API_CONFIGS);
  });

  // 从 API 加载的自定义模型（验证后存入，按 apiId 区分来源）
  const [customLoadedModels, setCustomLoadedModels] = useState<IModel[]>(() => safeParse<IModel[]>(scopedStorage.getItem('fc_ai_custom_loaded_models'), []).map(healGptImageHighTierParams));

  // 所有模型：内置 + 从 API 加载的
  const allModels = useMemo<IModel[]>(() => [...MOCK_MODELS, ...customLoadedModels], [customLoadedModels]);

  const [activeModels, setActiveModelsState] = useState<IModel[]>(() => {
    const cached = safeParse<IModel[]>(scopedStorage.getItem(KEY_ACTIVE_MODELS), []);
    // 取消内置模型自动勾选：仅保留用户通过 API 配置加载/自定义(isCustom)的模型自动激活；
    // 内置模型(MOCK_MODELS/VIDEO_MODELS)不再默认勾选，需要使用时在模型下拉中手动勾选。
    const map = new Map<string, IModel>();
    if (cached && Array.isArray(cached)) {
      cached.forEach(m => { if (m && m.id && m.isCustom && !map.has(m.id)) map.set(m.id, healGptImageHighTierParams(m)); });
    }
    return [...map.values()];
  });

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  // 左侧栏当前选择的参数，用于新增任务时继承
  const [newTaskParams, setNewTaskParamsState] = useState<Partial<ITask>>({
    imageCount: 1,
  });

  const [presets, setPresets] = useState<IPreset[]>(() => safeParse(scopedStorage.getItem(KEY_PRESETS), MOCK_PRESETS));

  // 提示词优化 API 配置
  const [textOptimizeConfig, setTextOptimizeConfig] = useState<ITextOptimizeConfig>(() => {
    const saved = scopedStorage.getItem(KEY_TEXT_OPTIMIZE_CONFIG);
    if (!saved) return DEFAULT_TEXT_OPTIMIZE_CONFIG;
    try {
      const parsed = JSON.parse(saved) as Partial<ITextOptimizeConfig>;
      return {
        ...DEFAULT_TEXT_OPTIMIZE_CONFIG,
        ...parsed,
        customModels: Array.isArray(parsed.customModels) ? parsed.customModels : [],
        loadedModels: Array.isArray(parsed.loadedModels) ? parsed.loadedModels : [],
      };
    } catch {
      return DEFAULT_TEXT_OPTIMIZE_CONFIG;
    }
  });

  // ---- Persist ----
  useEffect(() => { safeSetItem(KEY_PROJECTS, projects); }, [projects]);
  useEffect(() => { scopedStorage.setItem(KEY_CURRENT_PROJECT_ID, currentProjectId); }, [currentProjectId]);
  useEffect(() => { safeSetItem(KEY_TASKS, tasks); }, [tasks]);
  useEffect(() => { safeSetItem(KEY_ACTIVE_MODELS, activeModels); }, [activeModels]);
  useEffect(() => { safeSetItem('fc_ai_custom_loaded_models', customLoadedModels); }, [customLoadedModels]);
  useEffect(() => {
    logger.info('persisting apiConfigs, count=' + apiConfigs.length +
      ', hasKey=' + apiConfigs.map(c => c.id + ':' + (c.apiKey ? 'yes' : 'no')).join(','));
    safeSetItem(KEY_API_CONFIGS, apiConfigs);
  }, [apiConfigs]);
  useEffect(() => { safeSetItem(KEY_PRESETS, presets); }, [presets]);
  useEffect(() => { safeSetItem(KEY_TEXT_OPTIMIZE_CONFIG, textOptimizeConfig); }, [textOptimizeConfig]);

  // ---- NAS 配置同步：把 API 配置存一份到 NAS，换电脑 / 清缓存后自动拉回 ----
  const remoteEnabled = isRemoteConfigEnabled();
  const remoteBaseUrl = getRemoteConfigBaseUrl();
  const [remoteSyncState, setRemoteSyncState] = useState<RemoteSyncState>(remoteEnabled ? 'idle' : 'disabled');
  const [remoteSyncError, setRemoteSyncError] = useState('');
  const [remoteLastSyncAt, setRemoteLastSyncAt] = useState<number | null>(null);
  const remoteApplyingRef = useRef(false);
  /** 首次拉取成功前不允许自动推送，防止「新电脑空配置覆盖掉 NAS 上的好配置」 */
  const remoteReadyRef = useRef(false);
  const remoteTimerRef = useRef<number | null>(null);
  const remoteSnapshotRef = useRef<RemoteConfigPayload | null>(null);

  const buildRemoteSnapshot = useCallback((): RemoteConfigPayload => ({
    version: 1,
    updatedAt: new Date().toISOString(),
    apiConfigs,
    customLoadedModels,
    activeModels,
    textOptimizeConfig,
    cloudRecolorConfigs: getCloudRecolorConfigs(),
  }), [apiConfigs, customLoadedModels, activeModels, textOptimizeConfig]);

  // 把 NAS 上的快照落进本地 state（并短暂抑制回写，避免刚拉回就推回去）
  const applyRemotePayload = useCallback((cfg: RemoteConfigPayload) => {
    remoteApplyingRef.current = true;
    if (cfg.apiConfigs && cfg.apiConfigs.length > 0) {
      setApiConfigsState(mergeRemoteApiConfigs(cfg.apiConfigs, MOCK_API_CONFIGS));
    }
    if (cfg.customLoadedModels && cfg.customLoadedModels.length > 0) {
      setCustomLoadedModels(cfg.customLoadedModels.map(healGptImageHighTierParams));
    }
    if (cfg.activeModels && cfg.activeModels.length > 0) {
      setActiveModelsState(cfg.activeModels);
    }
    if (cfg.textOptimizeConfig) {
      setTextOptimizeConfig((prev) => ({ ...prev, ...cfg.textOptimizeConfig! }));
    }
    if (cfg.cloudRecolorConfigs && cfg.cloudRecolorConfigs.length > 0) {
      saveCloudRecolorConfigs(cfg.cloudRecolorConfigs);
    }
    setRemoteLastSyncAt(Date.now());
    setRemoteSyncError('');
    setRemoteSyncState('ok');
    window.setTimeout(() => { remoteApplyingRef.current = false; }, 800);
  }, []);

  // 启动时拉一次
  useEffect(() => {
    if (!remoteEnabled) return;
    let cancelled = false;
    setRemoteSyncState('pulling');
    pullRemoteConfig()
      .then((cfg) => {
        if (cancelled) return;
        remoteReadyRef.current = true;
        if (!cfg || !remoteHasMeaningfulData(cfg)) {
          setRemoteSyncState('ok');
          return;
        }
        logger.info('remote config loaded from NAS, updatedAt=' + (cfg.updatedAt || 'unknown'));
        applyRemotePayload(cfg);
      })
      .catch((e) => {
        if (cancelled) return;
        setRemoteSyncState('error');
        setRemoteSyncError(e instanceof Error ? e.message : String(e));
      });
    return () => { cancelled = true; };
  }, [remoteEnabled, applyRemotePayload]);

  // 配置变化后 1.5s 自动推送（去抖，避免每敲一个字都发请求）
  useEffect(() => {
    if (!remoteEnabled) return;
    remoteSnapshotRef.current = buildRemoteSnapshot();
    if (!remoteReadyRef.current) return;
    if (remoteApplyingRef.current) return;
    if (remoteTimerRef.current) window.clearTimeout(remoteTimerRef.current);
    remoteTimerRef.current = window.setTimeout(() => {
      const payload = remoteSnapshotRef.current;
      if (!payload) return;
      setRemoteSyncState('syncing');
      pushRemoteConfig(payload)
        .then(() => {
          setRemoteSyncState('ok');
          setRemoteSyncError('');
          setRemoteLastSyncAt(Date.now());
        })
        .catch((e) => {
          setRemoteSyncState('error');
          setRemoteSyncError(e instanceof Error ? e.message : String(e));
        });
    }, 1500);
    return () => { if (remoteTimerRef.current) window.clearTimeout(remoteTimerRef.current); };
  }, [remoteEnabled, buildRemoteSnapshot]);

  const remotePushNow = useCallback(async (): Promise<boolean> => {
    if (!remoteEnabled) return false;
    try {
      setRemoteSyncState('syncing');
      await pushRemoteConfig(buildRemoteSnapshot());
      remoteReadyRef.current = true;
      setRemoteSyncState('ok');
      setRemoteSyncError('');
      setRemoteLastSyncAt(Date.now());
      toast.success('API 配置已保存到 NAS');
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setRemoteSyncState('error');
      setRemoteSyncError(msg);
      toast.error(`保存到 NAS 失败：${msg}`);
      return false;
    }
  }, [remoteEnabled, buildRemoteSnapshot]);

  const remotePullNow = useCallback(async () => {
    if (!remoteEnabled) return;
    try {
      setRemoteSyncState('pulling');
      const cfg = await pullRemoteConfig();
      remoteReadyRef.current = true;
      if (!cfg || !remoteHasMeaningfulData(cfg)) {
        setRemoteSyncState('ok');
        setRemoteSyncError('');
        toast.info('NAS 上还没有保存过配置');
        return;
      }
      applyRemotePayload(cfg);
      toast.success('已从 NAS 载入配置');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setRemoteSyncState('error');
      setRemoteSyncError(msg);
      toast.error(`从 NAS 载入失败：${msg}`);
    }
  }, [remoteEnabled, applyRemotePayload]);

  const remoteSync = useMemo(() => ({
    enabled: remoteEnabled,
    state: remoteSyncState,
    url: remoteBaseUrl,
    lastSyncAt: remoteLastSyncAt,
    error: remoteSyncError,
    pushNow: remotePushNow,
    pullNow: remotePullNow,
  }), [remoteEnabled, remoteBaseUrl, remoteSyncState, remoteLastSyncAt, remoteSyncError, remotePushNow, remotePullNow]);

  // ---- 配置导入 / 导出：把 API 配置、模型、参数预设整体打包成 JSON ----
  const exportConfigBundle = useCallback((): ConfigBundle => ({
    app: CONFIG_BUNDLE_APP_ID,
    version: 1,
    updatedAt: new Date().toISOString(),
    exportedAt: new Date().toISOString(),
    apiConfigs,
    customLoadedModels,
    activeModels,
    textOptimizeConfig,
    cloudRecolorConfigs: getCloudRecolorConfigs(),
    presets,
    customPresets: safeParse<unknown[]>(scopedStorage.getItem('fc_ai_custom_presets_v1'), []),
    presetFavorites: safeParse<unknown[]>(scopedStorage.getItem('fc_ai_preset_favorites_v1'), []),
  }), [apiConfigs, customLoadedModels, activeModels, textOptimizeConfig, presets]);

  const importConfigBundle = useCallback((input: unknown): { applied: string[]; skipped: string[] } => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('文件内容不是有效的配置对象');
    }
    // 兼容两种来源：完整导出包（有 app 字段）与 NAS 同步包
    const bundle = input as Partial<ConfigBundle>;
    const appId = (bundle as { app?: unknown }).app;
    if (typeof appId === 'string' && appId && appId !== CONFIG_BUNDLE_APP_ID) {
      throw new Error(`这不是本工作台的配置文件（app=${appId}）`);
    }
    const applied: string[] = [];
    const skipped: string[] = [];

    if (Array.isArray(bundle.apiConfigs) && bundle.apiConfigs.length > 0) {
      // 以「当前配置」为底，导入项按 id 覆盖：文件里没带的槽位保持现状，不会被清空
      setApiConfigsState((prev) => mergeRemoteApiConfigs(bundle.apiConfigs as IApiConfig[], prev));
      applied.push(`接口配置 ${bundle.apiConfigs.length} 项`);
    } else {
      skipped.push('接口配置');
    }

    if (Array.isArray(bundle.customLoadedModels) && bundle.customLoadedModels.length > 0) {
      const incomingModels = (bundle.customLoadedModels as IModel[]).map(healGptImageHighTierParams);
      setCustomLoadedModels((prev) => {
        const map = new Map<string, IModel>();
        prev.forEach((m) => { if (m && m.id) map.set(m.id, m); });
        incomingModels.forEach((m) => { if (m && m.id) map.set(m.id, m); });
        return Array.from(map.values());
      });
      applied.push(`模型 ${bundle.customLoadedModels.length} 个`);
    } else {
      skipped.push('模型库');
    }

    if (Array.isArray(bundle.activeModels) && bundle.activeModels.length > 0) {
      const incomingActive = (bundle.activeModels as IModel[]).filter((m) => m && m.id);
      setActiveModelsState((prev) => {
        const map = new Map<string, IModel>();
        prev.forEach((m) => { if (m && m.id) map.set(m.id, m); });
        incomingActive.forEach((m) => map.set(m.id, m));
        return Array.from(map.values());
      });
      applied.push(`启用模型 ${bundle.activeModels.length} 个`);
    }

    if (bundle.textOptimizeConfig && typeof bundle.textOptimizeConfig === 'object') {
      setTextOptimizeConfig((prev) => ({ ...prev, ...(bundle.textOptimizeConfig as ITextOptimizeConfig) }));
      applied.push('提示词优化 API');
    }

    if (Array.isArray(bundle.cloudRecolorConfigs) && bundle.cloudRecolorConfigs.length > 0) {
      const cur = getCloudRecolorConfigs();
      const map = new Map<string, CloudRecolorConfig>();
      cur.forEach((c) => { if (c && c.id) map.set(c.id, c); });
      (bundle.cloudRecolorConfigs as CloudRecolorConfig[]).forEach((c) => { if (c && c.id) map.set(c.id, c); });
      saveCloudRecolorConfigs(Array.from(map.values()));
      applied.push(`云端换色 API ${bundle.cloudRecolorConfigs.length} 条`);
    }

    if (Array.isArray(bundle.presets) && bundle.presets.length > 0) {
      const incomingPresets = bundle.presets as IPreset[];
      setPresets((prev) => {
        const map = new Map<string, IPreset>();
        prev.forEach((p) => { if (p && p.id) map.set(p.id, p); });
        incomingPresets.forEach((p) => { if (p && p.id) map.set(p.id, p); });
        return Array.from(map.values());
      });
      applied.push(`参数预设 ${bundle.presets.length} 个`);
    }

    if (Array.isArray(bundle.customPresets)) {
      scopedStorage.setItem('fc_ai_custom_presets_v1', JSON.stringify(bundle.customPresets));
      applied.push('自定义预设');
    }

    if (Array.isArray(bundle.presetFavorites)) {
      scopedStorage.setItem('fc_ai_preset_favorites_v1', JSON.stringify(bundle.presetFavorites));
      applied.push('预设收藏');
    }

    if (applied.length === 0) {
      throw new Error('文件里没有可导入的内容（确认是本工作台导出的配置文件）');
    }
    return { applied, skipped };
  }, []);

  // ---- Computed ----
  const currentProject = useMemo(
    () => projects.find(p => p.id === currentProjectId),
    [projects, currentProjectId]
  );

  const projectTasks = useMemo(
    () => tasks.filter(t => t.projectId === currentProjectId && !t.featureStudio),
    [tasks, currentProjectId]
  );

  const taskStats = useMemo<TaskStats>(() => {
    const list = projectTasks;
    return {
      total: list.length,
      queued: list.filter(t => t.status === 'pending' || t.status === 'generating').length,
      completed: list.filter(t => t.status === 'completed').length,
      failed: list.filter(t => t.status === 'failed').length,
    };
  }, [projectTasks]);

  // ---- Project Actions ----
  const setCurrentProjectId = useCallback((id: string) => {
    setCurrentProjectIdState(id);
    // Load tasks for new project
    const saved = scopedStorage.getItem(KEY_TASKS);
    const allTasks: ITask[] = saved ? safeParse<ITask[]>(saved, []) : MOCK_TASKS;
    const projectTasksList = sanitizeBlobUrls(allTasks.filter(t => t.projectId === id));
    if (projectTasksList.length === 0 && id) {
      // Create default task for empty project
      const newTask: ITask = {
        id: `t_${Date.now()}`,
        projectId: id,
        index: 1,
        enabled: true,
        status: 'pending',
        referenceImages: [],
        prompt: '',
        model: activeModels[0]?.id || 'gpt-image-2',
        modelLabel: activeModels[0]?.name || 'gpt-image-2',
        ratio: activeModels[0]?.resolutions.find((r: string) => r === '1K · 1:1 正方形 · 1024×1024') || activeModels[0]?.resolutions[0] || '1K · 1:1 正方形 · 1024×1024',
        quality: activeModels[0]?.qualities.find((q: string) => q.startsWith('High')) || activeModels[0]?.qualities[0] || 'High（模型原生高质量 · PNG 无损）',
        imageCount: 4,
        results: [],
        createdAt: Date.now(),
      };
      setTasks(prev => [...prev, newTask]);
    } else {
      setTasks(allTasks);
    }
  }, [activeModels]);

  const addProject = useCallback((name: string) => {
    const newProject: IProject = {
      id: `p_${Date.now()}`,
      name,
      techType: 'AI图生图',
      bizTag: '电商/女装',
      isShared: false,
      taskCount: 1,
      createdAt: Date.now(),
    };
    setProjects(prev => [...prev, newProject]);
    const newTask: ITask = {
      id: `t_${Date.now()}`,
      projectId: newProject.id,
      index: 1,
      enabled: true,
      status: 'pending',
      referenceImages: [],
      prompt: '',
      model: activeModels[0]?.id || 'gpt-image-2',
      modelLabel: activeModels[0]?.name || 'gpt-image-2',
      ratio: activeModels[0]?.resolutions.find((r: string) => r === '1K · 1:1 正方形 · 1024×1024') || activeModels[0]?.resolutions[0] || '1K · 1:1 正方形 · 1024×1024',
      quality: activeModels[0]?.qualities.find((q: string) => q.startsWith('High')) || activeModels[0]?.qualities[0] || 'High（模型原生高质量 · PNG 无损）',
      imageCount: 4,
      results: [],
      createdAt: Date.now(),
    };
    setTasks(prev => [...prev, newTask]);
  }, [activeModels]);

  const renameProject = useCallback((id: string, name: string) => {
    setProjects(prev => prev.map(p => p.id === id ? { ...p, name } : p));
  }, []);

  const deleteProject = useCallback((id: string) => {
    setProjects(prev => prev.filter(p => p.id !== id));
    setTasks(prev => prev.filter(t => t.projectId !== id));
    if (currentProjectId === id) {
      const remaining = projects.filter(p => p.id !== id);
      if (remaining.length > 0) {
        setCurrentProjectIdState(remaining[0].id);
      }
    }
  }, [currentProjectId, projects]);

  const duplicateProject = useCallback((id: string) => {
    const project = projects.find(p => p.id === id);
    if (!project) return;
    const newId = `p_${Date.now()}`;
    const newProject: IProject = {
      ...project,
      id: newId,
      name: `${project.name} 副本`,
      createdAt: Date.now(),
    };
    setProjects(prev => [...prev, newProject]);
    // Duplicate tasks
    const origTasks = tasks.filter(t => t.projectId === id);
    const newTasks = origTasks.map((t, i) => ({
      ...t,
      id: `t_${Date.now()}_${i}`,
      projectId: newId,
      index: i + 1,
      createdAt: Date.now(),
      results: [],
      status: 'pending' as const,
    }));
    setTasks(prev => [...prev, ...newTasks]);
  }, [projects, tasks]);

  const toggleShareProject = useCallback((id: string) => {
    setProjects(prev => prev.map(p => p.id === id ? { ...p, isShared: !p.isShared } : p));
  }, []);

  // ---- Task Actions ----
  const setNewTaskParams = useCallback((params: Partial<ITask>) => {
    setNewTaskParamsState(prev => ({ ...prev, ...params }));
  }, []);

  const addTask = useCallback((params?: Partial<ITask>) => {
    const projTasks = tasks.filter(t => t.projectId === currentProjectId);
    const maxIndex = Math.max(...projTasks.map(t => t.index), 0);
    const defaultModel = activeModels[0];
    // 参数优先级：调用传入 > newTaskParams（左侧栏当前值）> 硬编码默认值
    const merged = { ...newTaskParams, ...params };
    const newTask: ITask = {
      id: `t_${Date.now()}`,
      projectId: currentProjectId,
      index: maxIndex + 1,
      enabled: true,
      status: 'pending',
      referenceImages: merged.referenceImages ?? [],
      prompt: merged.prompt ?? '',
      negativePrompt: merged.negativePrompt,
      model: merged.model ?? defaultModel?.id ?? 'gpt-image-2',
      modelLabel: merged.modelLabel ?? defaultModel?.name ?? 'gpt-image-2',
      ratio: merged.ratio ?? (defaultModel?.resolutions.find((r: string) => r === '1K · 1:1 正方形 · 1024×1024') || defaultModel?.resolutions[0] || '1K · 1:1 正方形 · 1024×1024'),
      quality: merged.quality ?? (defaultModel?.qualities.find((q: string) => q.startsWith('High')) || defaultModel?.qualities[0] || 'High（模型原生高质量 · PNG 无损）'),
      imageCount: merged.imageCount ?? 1,
      background: merged.background,
      featureId: merged.featureId,
      featureStudio: merged.featureStudio,
      results: [],
      createdAt: Date.now(),
    };
    setTasks(prev => [...prev, newTask]);
    setProjects(prev => prev.map(p => p.id === currentProjectId ? { ...p, taskCount: p.taskCount + 1 } : p));
    return newTask.id;
  }, [currentProjectId, activeModels, tasks, newTaskParams]);

  const removeTask = useCallback((taskId: string) => {
    setTasks(prev => {
      const filtered = prev.filter(t => t.id !== taskId);
      // Reindex remaining tasks of same project
      const task = prev.find(t => t.id === taskId);
      if (!task) return filtered;
      const projId = task.projectId;
      let idx = 1;
      return filtered.map(t => {
        if (t.projectId === projId) {
          return { ...t, index: idx++ };
        }
        return t;
      });
    });
    setProjects(prev => prev.map(p => p.id === currentProjectId ? { ...p, taskCount: Math.max(0, p.taskCount - 1) } : p));
  }, [currentProjectId]);

  const updateTask = useCallback((taskId: string, updates: Partial<ITask>) => {
    setTasks(prev => prev.map(t => t.id === taskId ? { ...t, ...updates } : t));
  }, []);

  // 标记生成结果已下载
  const markResultDownloaded = useCallback((taskId: string, resultId: string, format: 'jpg' | 'png') => {
    setTasks(prev => prev.map(t => {
      if (t.id !== taskId) return t;
      return {
        ...t,
        results: t.results.map(r => {
          if (r.id !== resultId) return r;
          return format === 'jpg'
            ? { ...r, downloadedJpg: true }
            : { ...r, downloadedPng: true };
        }),
      };
    }));
  }, []);

  const applyParamsToAll = useCallback((params: Partial<ITask>) => {
    setTasks(prev => prev.map(t => {
      if (t.projectId === currentProjectId && t.enabled) {
        return { ...t, ...params };
      }
      return t;
    }));
  }, [currentProjectId]);

  // 模型是否可用：其所属 API 配置已验证通过（内置按 apiType 匹配，自定义按 apiConfigId 匹配）
  const hasUsableApi = useCallback((modelId: string): boolean => {
    const mi = allModels.find(m => m.id === modelId);
    if (!mi) return false;
    if (mi.isCustom && mi.apiConfigId) {
      return apiConfigs.some(c => c.id === mi.apiConfigId && !!c.baseUrl && !!c.apiKey && c.status === 'verified');
    }
    if (mi.apiType === 'custom') {
      // 内置 custom 类型模型（如 flux 系列）：任一自定义兼容接口验证通过即可用
      return apiConfigs.some(c => c.type === 'custom' && !!c.baseUrl && !!c.apiKey && c.status === 'verified');
    }
    if (mi.apiType) {
      return apiConfigs.some(c => c.type === mi.apiType && !!c.baseUrl && !!c.apiKey && c.status === 'verified');
    }
    return false;
  }, [allModels, apiConfigs]);

  // 从模型档位中找 2K · 3:4（无 2K 3:4 时回落该模型最高 3:4 档；都没有返回 undefined 保持模板比例）
  const resolve2K34Ratio = useCallback((modelId: string): string | undefined => {
    const key = matchModelPresetKey(modelId);
    const res = key ? (MODEL_RESOLUTIONS[key] || MODEL_RESOLUTIONS['flux-1.1-pro']) : (MODEL_RESOLUTIONS['flux-1.1-pro'] || []);
    if (!Array.isArray(res) || res.length === 0) return undefined;
    const r2k34 = res.find(r => r.includes('2K') && r.includes('3:4'));
    if (r2k34) return r2k34;
    const r34 = res.filter(r => r.includes('3:4'));
    return r34.length > 0 ? r34[r34.length - 1] : undefined;
  }, []);

  // 一键应用功能模板：载入预置提示词 + 自动推荐模型（按已配置 API 适配）+ 默认参数（免填关键词）
  const applyFeature = useCallback((featureId: string): IFeatureTemplate | null => {
    const tpl = getFeatureTemplate(featureId);
    if (!tpl) return null;
    const isVideo = isVideoModel(tpl.recommendedModel);
    // 视频模型自动激活（加入 activeModels，使模型下拉可显示/切换）
    if (isVideo && hasUsableApi(tpl.recommendedModel)) {
      setActiveModelsState(prev =>
        prev.some(m => m.id === tpl.recommendedModel)
          ? prev
          : [...prev, ...VIDEO_MODELS.filter(vm => !prev.some(p => p.id === vm.id))],
      );
    }
    // 自动预设合适模型：推荐模型对应 API 未配置时，按 customModels 依次找第一个可用的；都没有则退回推荐模型
    let modelId = tpl.recommendedModel;
    if (!isVideo) {
      const candidates = [tpl.recommendedModel, ...(tpl.customModels || [])];
      modelId = candidates.find(m => hasUsableApi(m)) || tpl.recommendedModel;
    }
    const modelLabel = isVideo
      ? (VIDEO_MODELS.find(m => m.id === modelId)?.name || modelId)
      : (allModels.find(m => m.id === modelId)?.name || modelId);
    // 尺寸统一预设 2K · 3:4（图片功能；视频功能保持模板比例）
    let ratio = tpl.params.ratio;
    if (!isVideo && tpl.mode !== 'library') {
      ratio = resolve2K34Ratio(modelId) ?? ratio;
    }
    const update: Partial<ITask> = {
      model: modelId,
      modelLabel,
      prompt: tpl.prompt,
      negativePrompt: tpl.negativePrompt || undefined,
      imageCount: tpl.params.imageCount || 1,
      background: tpl.params.background,
      featureId: tpl.id,
    };
    if (ratio) update.ratio = ratio;
    if (tpl.params.quality) update.quality = tpl.params.quality;
    if (tpl.params.duration) update.duration = tpl.params.duration;
    // 所有功能模板点击后都自动创建任务行，让用户直接看到对应的任务条
    addTask(update);
    return tpl;
  }, [applyParamsToAll, addTask, setNewTaskParamsState, hasUsableApi, resolve2K34Ratio, allModels]);

  // 根据模型 ID 查找对应的 API 配置
  // ⑦ ref 同步最新 tasks：消除生成函数闭包读旧 state 的竞态
  const tasksRef = useRef<ITask[]>(tasks);
  tasksRef.current = tasks;
  // ① 全局单并发锁：同一时刻只允许一个生成请求在途（防上游限流、防多任务并发重复扣费）
  const generatingTaskIdsRef = useRef<Set<string>>(new Set());
  // ③ 渠道健康：各 API 渠道连续失败计数与冷却
  const [channelHealth, setChannelHealth] = useState<Record<string, { fails: number; cooldownUntil: number }>>({});
  const markChannelHealthy = useCallback((cfgId: string) => {
    if (!cfgId) return;
    setChannelHealth(prev => (prev[cfgId] && prev[cfgId].fails > 0) ? { ...prev, [cfgId]: { fails: 0, cooldownUntil: 0 } } : prev);
  }, []);
  const markChannelUnhealthy = useCallback((cfgId: string) => {
    if (!cfgId) return;
    setChannelHealth(prev => {
      const cur = prev[cfgId] || { fails: 0, cooldownUntil: 0 };
      const fails = cur.fails + 1;
      // 连续 3 次失败冷却 2 分钟，之后自动恢复尝试
      const cooldownUntil = fails >= 3 ? Date.now() + 120000 : cur.cooldownUntil;
      return { ...prev, [cfgId]: { fails, cooldownUntil } };
    });
  }, []);

  const findApiConfigForModel = useCallback((modelId: string): IApiConfig | null => {
    // 渠道是否健康（未冷却）
    const isHealthy = (c: IApiConfig) => {
      const h = channelHealth[c.id];
      if (!h || h.fails < 3) return true;
      return Date.now() >= h.cooldownUntil;
    };
    // 1. 先在 allModels 中查找，有 apiConfigId 的直接匹配
    const modelInfo = allModels.find(m => m.id === modelId);
    const candidates: IApiConfig[] = [];
    if (modelInfo?.apiConfigId) {
      const cfg = apiConfigs.find(c => c.id === modelInfo.apiConfigId);
      if (cfg?.baseUrl && cfg?.apiKey) candidates.push(cfg);
    }

    // 2. 内置模型：根据 apiType 匹配对应类型的已配置 API
    if (modelInfo?.apiType && modelInfo.apiType !== 'custom') {
      const cfgs = apiConfigs.filter(c => c.type === modelInfo.apiType && c.baseUrl && c.apiKey && c.status === 'verified');
      cfgs.forEach(cfg => { if (!candidates.some(x => x.id === cfg.id)) candidates.push(cfg); });
    }

    // 3. 兜底：找第一个已验证且有 baseUrl/apiKey 的配置
    if (candidates.length === 0) {
      const fb = apiConfigs.find(c => c.baseUrl && c.apiKey && c.status === 'verified');
      if (fb) candidates.push(fb);
    }
    // ③ 优先健康渠道；全部冷却则退回第一个（避免永久无渠道）
    return candidates.find(isHealthy) || candidates[0] || null;
  }, [allModels, apiConfigs, channelHealth]);


  // ---- Generate ----
  const generateTask = useCallback(async (taskId: string, append = false) => {
    const task = tasksRef.current.find(t => t.id === taskId);
    if (!task || !task.prompt.trim()) return;
    // ① 任务级锁：仅阻止同一任务重复触发，不同任务可并发
    if (generatingTaskIdsRef.current.has(taskId)) {
      toast.warning('该任务正在生成中，请稍候');
      return;
    }
    generatingTaskIdsRef.current.add(taskId);

    // 追加模式：记录本次追加张数，更新总张数用于占位框显示
    const appendCount = task.imageCount || 1;
    // 不支持一次返回多张的模型，强制 n=1，避免自动补齐多次请求重复扣费
    const modelLower = task.model.toLowerCase();
    const supportsBatch = modelLower.includes('gpt-image'); // 仅 gpt-image 系列官方支持 n>1
    // gemini/nano-banana 款式上身双槽：generations 单图每次只出 1 张，用"补齐循环逐张(n=1)补足"支持多张。
    // 若不纳入多张支持：body 会发 n=2 被上游按 2 扣费、却只回 1 张（扣费与结果不一致）。
    const isGeminiTryonMulti = task.featureId === 'shoot-tryon' &&
      (modelLower.includes('nano-banana') || modelLower.includes('gemini')) &&
      (task.imageCount || 1) > 1;
    const multiEnabled = supportsBatch || isGeminiTryonMulti;
    const actualRequestedCount = multiEnabled ? (append ? appendCount : (task.imageCount || 1)) : 1;
    const requestedCount = actualRequestedCount;
    // 移除背景（本地 RMBG 逐张抠图）：占位张数按参考图数量显示，而非 imageCount
    const isLocalRemoveBg = task.featureId === 'design-remove-bg';
    const totalImageCount = isLocalRemoveBg
      ? (task.referenceImages?.length || 1)
      : (multiEnabled ? (append ? task.results.length + appendCount : (task.imageCount || 1)) : (append ? task.results.length + 1 : 1));

    setTasks(prev => prev.map(t => t.id === taskId ? { ...t, status: 'generating', imageCount: totalImageCount, errorMsg: undefined, startedAt: Date.now(), completedAt: undefined, durationMs: undefined } : t));

    const generateStartTime = Date.now();

    // ===== 2.6 专属：usage 采集（仅 2.6 采集/展示，其他模型完全不进入这段逻辑）=====
    const _isGpt26Task = modelLower.includes('gpt-image-2.6') || modelLower.includes('gpt_image_2.6');
    let usageAcc: { input: number; output: number; text: number; image: number } | null = null;
    let revisedPromptForTask: string | undefined;
    const addUsage = (u: any) => {
      if (!_isGpt26Task || !u || typeof u !== 'object') return;
      const input = Number(u.input_tokens ?? u.inputTokens) || 0;
      const output = Number(u.output_tokens ?? u.outputTokens) || 0;
      const text = Number(u.input_tokens_details?.text_tokens) || 0;
      const image = Number(u.input_tokens_details?.image_tokens) || 0;
      if (!input && !output) return;
      if (!usageAcc) usageAcc = { input: 0, output: 0, text: 0, image: 0 };
      usageAcc.input += input;
      usageAcc.output += output;
      usageAcc.text += text;
      usageAcc.image += image;
    };

    // 超时保护：图生图/4K大图可能需要较长时间，放宽到5分钟
    // gpt-image-2 全系（2 / 2.5 / 2.6）出 4K+High 单张实测常需 3~5 分钟，官方建议客户端超时 600s；
    // 若按 300s 截断，前端会先 abort → 图看不到但上游已扣费（"扣费成功却没显示"即此形态）。其他模型维持 5 分钟。
    const _modelLowerForTimeout = (task.model || '').toLowerCase();
    const GENERATE_TIMEOUT_MS = _modelLowerForTimeout.includes('gpt-image-2') ? 600000 : 300000;
        const fetchWithTimeout = (url: string, init: RequestInit = {}): Promise<Response> => {
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), GENERATE_TIMEOUT_MS);
            return fetch(url, { ...init, signal: controller.signal }).finally(() => {
        window.clearTimeout(timeoutId);
      });
    };

    // ===== 调试日志 Step 1: 任务基础参数 =====
    const debugPrefix = `[生成调试 #${task.index}]`;
    // eslint-disable-next-line no-console
    logger.info(`${debugPrefix} ========== 开始生成 ==========`);
      logger.info(`${debugPrefix} 📌 版本标记: v1.6.0-nas-sync`);
    // eslint-disable-next-line no-console
    logger.info(`${debugPrefix} 任务ID:`, String(task.id));
    // eslint-disable-next-line no-console
    logger.info(`${debugPrefix} 模型ID (原始):`, String(task.model));
    // eslint-disable-next-line no-console
    logger.info(`${debugPrefix} 提示词:`, String(task.prompt));
    // eslint-disable-next-line no-console
    logger.info(`${debugPrefix} 负向提示词:`, String(task.negativePrompt || '(无)'));
    // eslint-disable-next-line no-console
    logger.info(`${debugPrefix} 分辨率ratio原文:`, String(task.ratio));
    // eslint-disable-next-line no-console
    logger.info(`${debugPrefix} 质量:`, String(task.quality));
    // eslint-disable-next-line no-console
    logger.info(`${debugPrefix} 张数:`, String(task.imageCount));

    // 这些变量定义在 try 外，catch 中可以引用
    let lastError: string | null = null;
    let lastFullError: string | null = null;
    // 失败原因归类：'' 未判定 / 'channel' 上游渠道不可用(503/502/500/无渠道) / 'endpoint' 端点不存在(404/405) / 'param' 参数被拒(400) / 'network' 连接中断(Failed to fetch/空响应/超时)
    let lastFailureReason: '' | 'channel' | 'endpoint' | 'param' | 'network' = '';
    let apiConfig: IApiConfig | null = null;

    // ===== 移除背景：本地 RMBG 抠图（不上 API、不扣费、不重绘、不偏色） =====
    if (task.featureId === 'design-remove-bg' && task.referenceImages && task.referenceImages.length > 0) {
      const refs = task.referenceImages;
      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 🖼️ 移除背景：走本地 RMBG 抠图（不调 API、不扣费），共 ${refs.length} 张参考图`);
      try {
        toast.info('本地 RMBG 抠图中（首次约176MB模型加载，之后缓存秒开）…');
        // 逐张抠图（顺序执行，避免 worker 并发冲突），每张参考图输出一张透明 PNG
        const localList = [];
        for (const ref of refs) {
          // eslint-disable-next-line no-console
          logger.info(`${debugPrefix}   🖼️ 抠图 ${ref.name || '参考图'}…`);
          const local = await removeBackgroundLocal(ref.url);
          localList.push(local);
          // eslint-disable-next-line no-console
          logger.info(`${debugPrefix}   ✅ ${local.width}×${local.height}`);
        }
        const newResults = localList.map((local, i) => ({
          id: `r_${Date.now()}_${i}`,
          url: local.url,
          model: task.model,
          prompt: task.prompt,
          createdAt: Date.now(),
          width: local.width,
          height: local.height,
        }));
        setTasks(prev => prev.map(t => t.id === taskId ? {
          ...t,
          status: 'completed',
          results: newResults,
          errorMsg: undefined,
          completedAt: Date.now(),
          durationMs: Date.now() - generateStartTime,
        } : t));
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} ✅ 本地 RMBG 抠图完成，共 ${localList.length} 张透明PNG`);
        return;
      } catch (localErr) {
        // eslint-disable-next-line no-console
        logger.error(`${debugPrefix} ⚠️ 本地 RMBG 抠图失败，回退到 API 生成：${String(localErr)}`);
        toast.error('本地抠图失败，已回退到 API 生成');
        // 不 return，继续走下方正常 API 流程
      }
    }

    try {
      // 找到对应 API 配置
      apiConfig = findApiConfigForModel(task.model);
      if (!apiConfig || !apiConfig.baseUrl || !apiConfig.apiKey) {
        // eslint-disable-next-line no-console
        logger.error(`${debugPrefix} ❌ 未找到可用的 API 配置`);
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} 所有 apiConfigs:`, String(apiConfigs.map(c => ({ id: c.id, type: c.type, status: c.status, hasBaseUrl: !!c.baseUrl, hasKey: !!c.apiKey }))));
        throw new Error('未找到可用的 API 配置，请先在「API接口」页面配置并验证');
      }

      // ===== 调试日志 Step 2: API 配置 =====
      const maskedKey = apiConfig.apiKey.length > 8
        ? apiConfig.apiKey.slice(0, 4) + '****' + apiConfig.apiKey.slice(-4)
        : '***';
      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 匹配到API配置:`, String({
        id: apiConfig.id,
        type: apiConfig.type,
        baseUrl: apiConfig.baseUrl,
        apiKey: maskedKey,
        status: apiConfig.status,
      }));

      const realModelId = getRealModelId(task.model);
      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 真实模型ID (去掉前缀后):`, String(realModelId));

      const { width, height } = parseSizeFromRatio(task.ratio);
      const sizeStr = `${width}x${height}`;
      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 解析出的尺寸:`, String({ width, height, sizeStr }));

      // ===== 逐张落库：每成功一张就立刻写回任务结果 =====
      // 多张生成时剩余张数靠"逐张请求"补足，若等全部补齐才写回，用户会觉得"一张已扣费成功却一直不显示"。
      // 这里把当前已拿到的图片即时写入任务（id 以 partial_ 开头，收尾时会被完整结果替换，不产生重复）。
      const pushPartialResults = (urls: string[]) => {
        if (urls.length === 0) return;
        setTasks(prev => prev.map(t => {
          if (t.id !== taskId) return t;
          const kept = t.results.filter(r => !String(r.id).startsWith('partial_'));
          const added = urls.map((url, i) => ({
            id: `partial_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
            url,
            model: task.model,
            prompt: task.prompt,
            createdAt: Date.now(),
            width,
            height,
          }));
          return { ...t, results: [...kept, ...added] };
        }));
      };

      // 检查是否是"自适应尺寸"，如果是则不传 size
      let isAutoSize = task.ratio.includes('自适应') || task.ratio.includes('自动') || task.ratio.includes('自由尺寸') || task.ratio.includes('由模型决定');
      // 自动检测：模型名已包含分辨率标识（-1k/-2k/-3k/-4k/-1080p/-2160p/-hd/-fhd等）时，不传size参数
      const modelHasResolutionSuffix = /-(1k|2k|3k|4k|1080p|2160p|720p|480p|hd|fhd|uhd|qhd)(?=[-_]|$)/i.test(realModelId);
      if (modelHasResolutionSuffix && !isAutoSize) {
        isAutoSize = true;
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} 🔧 模型名已含分辨率标识(${realModelId})，自动跳过size参数，避免平台重复附加分辨率`);
      }
      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 是否自适应尺寸:`, String(isAutoSize));

      const presetKey = matchModelPresetKey(task.model);
      const isGoogleModel = presetKey?.startsWith('nano-banana') || presetKey?.startsWith('gemini');
      // gpt-image-2.6 专属：自定义尺寸四规则前置校验（不通过就直接拦在本地，避免上游 400 且请求已计费）
      if ((presetKey === 'gpt-image-2.6-flare' || presetKey === 'gpt-image-2.6-sunburst') && !isAutoSize) {
        const sizeMatch = sizeStr.match(/^(\d+)x(\d+)$/);
        if (sizeMatch) {
          const sw = Number(sizeMatch[1]);
          const sh = Number(sizeMatch[2]);
          const problems: string[] = [];
          if (sw % 16 !== 0 || sh % 16 !== 0) problems.push('宽高必须都是 16 的倍数');
          if (sw > 3840 || sh > 3840) problems.push('单边不得超过 3840');
          if (Math.max(sw / sh, sh / sw) > 3) problems.push('宽高比必须在 1:3 ~ 3:1 之间');
          if (sw * sh < 655360) problems.push('总像素必须 ≥ 655360');
          if (problems.length > 0) {
            throw new Error(`尺寸 ${sw}x${sh} 不符合官方四规则：${problems.join('；')}。请修改尺寸后再生成（直接发送会被上游 400 拒绝，且请求已计费）。`);
          }
        }
      }
      // Inpaint 局部重绘模型（FLUX Kontext / MJ inpaint / 豆包 SeedEdit）：官方 edits 只认 image+mask+prompt，
      // 不传 n / size / response_format / negative_prompt / strength，避免服务器拒绝或断连
      const isInpaintModel = presetKey === 'flux-kontext' || presetKey === 'mj-inpaint' || presetKey === 'doubao-seededit-3.0-i2i';

      // 构造请求体（OpenAI 兼容格式）
      const body: Record<string, unknown> = {
        model: realModelId,
        prompt: task.prompt,
      };
      // inpaint 模型不传 n（官方固定单张）；其他模型按需传 n
      if (!isInpaintModel) {
        const rawN = append ? appendCount : (task.imageCount || 1);
        // gpt-image 官方 n 上限 10：超出会被上游 400。这里单次 clamp 到 10，
        // 剩余张数由下方"数量不足补齐"循环（每次 n=1）补足，最终张数仍等于用户请求数。
        // gpt-image-2.6 官方 n 上限 10：超出会被上游 400。仅对 2.6 生效（2 / 2.5 行为保持原样），
        // 剩余张数由下方"数量不足补齐"循环（每次 n=1）补足，最终张数仍等于用户请求数。
        const isGpt26PresetForN = presetKey === 'gpt-image-2.6-flare' || presetKey === 'gpt-image-2.6-sunburst';
        // 【渠道能力记忆】该 API 已被证实 n 只支持 1（如 edits 对 n=2 回 400 "n currently supports 1 only"）：
        // 主请求固定 n=1，剩余张数由下方「数量不足补齐」循环逐张并发补足，避免每次先失败一次
        if (apiConfig.singleImageOnly && rawN > 1) {
          body.n = 1;
          logger.info(`${debugPrefix} ⚠️ 该渠道 n 仅支持 1：请求 ${rawN} 张 → 主请求 n=1，剩余由补齐循环完成`);
        } else if (isGpt26PresetForN && rawN > 10) {
          body.n = 10;
          logger.info(`${debugPrefix} ⚠️ gpt-image-2.6 单次 n 上限 10：请求 ${rawN} → 单次发 10，剩余靠补齐循环完成`);
        } else {
          body.n = rawN;
        }
      }

      // 自适应尺寸不传 size；Google Gemini/Nano Banana 官方用 image_size+aspect_ratio，不用 size
      if (!isAutoSize && !isGoogleModel && !isInpaintModel) {
        if (presetKey?.startsWith('wan')) {
          // Wan 2.7 官方推荐缩写档位 1K/2K/4K（T2I 可 4K，I2I 最高 2K）
          const wm = task.ratio.match(/^(\d+(?:\.\d+)?K)/);
          if (wm) body.size = wm[1];
        } else if (presetKey?.startsWith('seedream') || presetKey?.startsWith('jimeng')) {
          // 火山 Seedream/即梦：官方 GenerateImages 用档位词 size(1K/2K/4K) + aspect_ratio，
          // 中转不认纯像素 size（如 3520x4704 会被降档为 2048x2048），必须发档位词 + 比例
          const sm = task.ratio.match(/^(\d+(?:\.\d+)?K)/);
          if (sm) body.size = sm[1];
          const ar = task.ratio.match(/(\d+):(\d+)/);
          if (ar) body.aspect_ratio = `${ar[1]}:${ar[2]}`;
        } else {
          body.size = sizeStr;
        }
      }
      if (!isAutoSize && isGoogleModel) {
        // nano-banana/gemini：
        // ① image_size 档位词 + aspect_ratio → images/generations 文生图（官方推荐，用户验证能出 1K-4K）
        // ② 同时带 size 像素 → 图生图 generations 端点（v1.3.x 旧版验证能出 4K；中转认 size 像素档位）
        const gm = task.ratio.match(/^(\d+(?:\.\d+)?K)\s*·\s*(\d+:\d+)/);
        if (gm) {
          body.image_size = gm[1];
          body.aspect_ratio = gm[2];
        }
        // 附加 size 像素（不覆盖 image_size；二者并存，中转认哪个用哪个）
        const pm = task.ratio.match(/(\d+)\s*×\s*(\d+)/);
        if (pm) {
          body.size = `${pm[1]}x${pm[2]}`;
        }
      }

      // 质量参数：不同 API 格式不同，按模型类型适配
      const qualityLower = task.quality.toLowerCase();
      if (presetKey === 'gpt-image-2') {
        // OpenAI GPT Image 2: quality = low / medium / high (官方支持集，非 dall-e 的 hd/standard)
        if (qualityLower.includes('high') || qualityLower.includes('hd') || qualityLower.includes('无损')) {
          body.quality = 'high';
        } else if (qualityLower.includes('low') || qualityLower.includes('低') || qualityLower.includes('快速')) {
          body.quality = 'low';
        } else {
          body.quality = 'medium';
        }
      } else if (presetKey === 'gpt-image-2.5-flare' || presetKey === 'gpt-image-2.5-sunburst' || presetKey === 'gpt-image-2.6-flare' || presetKey === 'gpt-image-2.6-sunburst') {
        // GPT Image 2.5 / 2.6: quality = auto / low / medium / high / xhigh / max
        if (qualityLower.includes('max') || qualityLower.includes('最高')) {
          body.quality = 'max';
        } else if (qualityLower.includes('xhigh') || qualityLower.includes('超高') || qualityLower.includes('x-high')) {
          body.quality = 'xhigh';
        } else if (qualityLower.includes('high') || qualityLower.includes('hd') || qualityLower.includes('高质量')) {
          body.quality = 'high';
        } else if (qualityLower.includes('medium') || qualityLower.includes('中等') || qualityLower.includes('平衡')) {
          body.quality = 'medium';
        } else if (qualityLower.includes('low') || qualityLower.includes('低') || qualityLower.includes('快速')) {
          body.quality = 'low';
        } else {
          body.quality = 'auto';
        }
        
        // 背景参数处理：auto / opaque / transparent
        if (task.background) {
          const bgLower = task.background.toLowerCase();
          if (bgLower.includes('transparent') || bgLower.includes('透明')) {
            body.background = 'transparent';
          } else if (bgLower.includes('opaque') || bgLower.includes('不透明')) {
            body.background = 'opaque';
          } else {
            body.background = 'auto';
          }
        }
      } else if (presetKey?.startsWith('grok')) {
        // Grok Imagine: 质量选项 1K/2K 映射到 resolution 参数
        if (qualityLower.includes('2k') || qualityLower.includes('2K')) {
          body.resolution = '2k';
        } else {
          body.resolution = '1k';
        }
        // quality 默认 medium
        body.quality = 'medium';
      }

      // ===== gpt-image-2.6 专属参数（严格隔离：仅 2.6 生效，不影响 2 / 2.5 / 其他模型族） =====
      const isGpt26Model = presetKey === 'gpt-image-2.6-flare' || presetKey === 'gpt-image-2.6-sunburst';
      if (isGpt26Model) {
        // complexity：low / medium / high（官方默认 high；官方同时说明 high 可能引入额外改动）
        // 图生图（有参考图）默认 medium 以保结构/身份，文生图沿用 high；用户手动设值优先
        const hasRefFor26 = !!(task.referenceImages && task.referenceImages.length > 0);
        const cxDefault = hasRefFor26 ? 'medium' : 'high';
        const cx = String(task.complexity || cxDefault).toLowerCase();
        body.complexity = (cx === 'low' || cx === 'medium') ? cx : 'high';

        // output_format：png / jpeg / webp / gif / svg，默认 png
        const ofRaw = String(task.outputFormat || 'png').toLowerCase();
        const ofAllowed = ['png', 'jpeg', 'webp', 'gif', 'svg'];
        let fmt = ofAllowed.includes(ofRaw) ? ofRaw : 'png';
        // 官方：透明背景不支持 JPEG / GIF，自动回落 png，避免 400
        if (body.background === 'transparent' && (fmt === 'jpeg' || fmt === 'gif')) {
          logger.warn(`${debugPrefix} ⚠️ 透明背景不支持 ${fmt}，已自动回落 png`);
          fmt = 'png';
        }
        body.output_format = fmt;

        // output_compression：仅 jpeg / webp，0-100
        if (fmt === 'jpeg' || fmt === 'webp') {
          const cRaw = Number(task.outputCompression);
          body.output_compression = Number.isFinite(cRaw) ? Math.max(0, Math.min(100, Math.round(cRaw))) : 85;
        }

        // GIF：frame_count 2-16（默认9）、frame_duration_ms（默认200）
        if (fmt === 'gif') {
          const fcRaw = Number(task.frameCount);
          body.frame_count = Number.isFinite(fcRaw) ? Math.max(2, Math.min(16, Math.round(fcRaw))) : 9;
          const fdRaw = Number(task.frameDurationMs);
          body.frame_duration_ms = Number.isFinite(fdRaw) ? Math.max(20, Math.round(fdRaw)) : 200;
        }

        // SVG：仅文生图、n 必须 1、需 svg.model（图生图时在下方 hasReference 判定后回落 png）
        if (fmt === 'svg') {
          body.svg = { model: String(task.svgModel || 'gpt-6-luna') };
        }
      }


      // 负向提示词（gpt-image 系列官方不支持 negative_prompt，跳过）
      if (task.negativePrompt?.trim() && !presetKey?.startsWith('gpt-image') && !isInpaintModel) {
        body.negative_prompt = task.negativePrompt;
      }

      // response_format：gpt-image 系列不支持此参数且总是返回 base64，故跳过；
      // inpaint 模型官方 edits 不接受 response_format，跳过；
      // 其他 API 设为 url（大多数 API 默认就是 url，显式指定增强兼容性）
      if (presetKey !== 'gpt-image-2' && presetKey !== 'gpt-image-2.5-flare' && presetKey !== 'gpt-image-2.5-sunburst' && presetKey !== 'gpt-image-2.6-flare' && presetKey !== 'gpt-image-2.6-sunburst' && !isInpaintModel) {
        body.response_format = 'url';
      }



      // ===== 判断是否为图生图模式（有参考图时走图生图） =====
      const hasReference = task.referenceImages && task.referenceImages.length > 0;
      // SVG 仅支持文生图且 n=1：有参考图或 n>1 时回落 png，避免上游 400（仅 2.6）
      if (isGpt26Model && body.output_format === 'svg') {        if (hasReference) {
          logger.warn(`${debugPrefix} ⚠️ SVG 仅支持文生图，当前含参考图，已回落 png`);
          body.output_format = 'png';
          delete body.svg;
        } else if (Number(body.n) > 1) {
          logger.warn(`${debugPrefix} ⚠️ SVG 仅支持 n=1，已强制 n=1`);
          body.n = 1;
        }
      }
      // markup 仅编辑端点（图生图）支持，文生图会静默失效：这里明确提示，避免用户以为标注生效
      if (isGpt26Model && !hasReference && task.markupDataUrl) {
        logger.warn(`${debugPrefix} ⚠️ markup 仅支持编辑端点（图生图），当前无参考图（文生图），已忽略标注层`);
      }
      // 2.6 同时设了 mask 与 markup 时以 mask 为准（逐像素掩码更精确，避免两者互相冲突）
      if (isGpt26Model && task.maskEnabled && task.maskDataUrl && task.markupDataUrl) {
        logger.warn(`${debugPrefix} ⚠️ 已设局部重绘蒙版，标注层 markup 本次不发送`);
      }
      let imageEditFiles: File[] = [];
      let imageEditBase64List: string[] = [];
      let isImageEditMode = false;
      // 双槽款式上身状态（model=模特底图 / style=衣服款式）。函数作用域声明，供后续端点/请求体分支读取。
      let isDualSlotTryon = false;
      let dualPresetKey = '';
      let dualIsOpenAIImage = false;
      let dualIsGoogle = false;
      let dualIsVolc = false;
      let dualIsGrok = false;
      let dualIsWan = false;
      let isFaceSwap = false;
      let isBgSwap = false;
      // 按模型家族生成 slot 感知指令前缀（函数作用域，供 chat/formdata/json 三处分支调用）
      let buildDualSlotInstruction: () => string = () => '';
      // 色彩保真指令后缀（根据 task.colorLevel/colorScope/colorIntensity 生成）
      let buildColorPreserveSuffix: () => string = () => '';

      // 图片处理工具：已移至 src/lib/api/imageUtils.ts（compressImage / fileToBase64 / getMaskFile / maskDataUrlToFile / getImageNaturalSize / resizeMaskFile / imageUrlToBlob）
      const maskFileCache: { file: File | null } = { file: null };

      if (hasReference) {
        const refs = task.referenceImages;
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} ========== 图生图：参考图信息 ==========`);
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} 参考图数量:`, String(refs.length));

        try {
          // 按 slot 排序：衣服款式(style)在前=参考图1，模特底图(model)在后=参考图2。
          // 该顺序与界面槽位（上传款式→上传模特）及用户手输提示词的"图1衣服、图2模特"一致，
          // 也与系统追加的结构化角色前缀编号对齐，避免编号错位导致换衣混乱。
          const slotOrder = (slot?: string) => {
            if (slot === 'style' || slot === 'base' || slot === 'fabric') return 0;  // 底图/衣服/面料=图1
            if (slot === 'model' || slot === 'face' || slot === 'fabric-style') return 1;  // 模特/人脸/款式底图=图2
            return 2;
          };
          const sortedRefs = [...refs].sort((a, b) => slotOrder(a.slot) - slotOrder(b.slot));
          // 并行处理所有参考图
          const processed = await Promise.all(
            sortedRefs.map(async (ref, idx) => {
              // eslint-disable-next-line no-console
              logger.info(`${debugPrefix} 参考图[${idx + 1}]: ${ref.name} (${(ref.size / 1024).toFixed(1)}KB, slot=${ref.slot || '无'})`);
              const rawFile = await imageUrlToBlob(ref.url, ref.name, debugPrefix);
              const compressed = await compressImage(rawFile, 2048, 0.85, debugPrefix);
              const b64 = await fileToBase64(compressed);
              return { file: compressed, b64 };
            })
          );
          imageEditFiles = processed.map((p) => p.file);
          imageEditBase64List = processed.map((p) => p.b64);
          isImageEditMode = true;

          // ===== 双槽检测：款式上身(style+model) 或 智能换脸(base+face) =====
          // sortedRefs 已按 slotOrder 排序：底图=图1在前，人脸/模特=图2在后
          const slotList = sortedRefs.map((r) => r.slot || '');
          const isStyleModel = slotList.includes('model') && slotList.includes('style');
          const isBaseFace = slotList.includes('base') && slotList.includes('face');
          const isBaseBg = slotList.includes('base') && slotList.includes('bg');
          const isBaseColor = slotList.includes('base') && slotList.includes('color');
          const isFabric = slotList.includes('fabric') && slotList.includes('fabric-style');
          isDualSlotTryon = isImageEditMode &&
            (isStyleModel || isBaseFace || isBaseBg || isBaseColor || isFabric) &&
            imageEditBase64List.length >= 2;
          isFaceSwap = isBaseFace && !isStyleModel;
          isBgSwap = isBaseBg && !isStyleModel && !isBaseFace;
          dualPresetKey = (matchModelPresetKey(task.model) || '').toLowerCase();
          dualIsOpenAIImage = dualPresetKey.startsWith('gpt-image');
          dualIsGoogle = dualPresetKey.startsWith('nano-banana') || dualPresetKey.startsWith('gemini');
          dualIsVolc = dualPresetKey.startsWith('seedream') || dualPresetKey.startsWith('jimeng');
          dualIsGrok = dualPresetKey.startsWith('grok');
          dualIsWan = dualPresetKey.startsWith('wan');
          // eslint-disable-next-line no-console
          if (isDualSlotTryon) {
            logger.info(`${debugPrefix} 👥 双槽${isFaceSwap ? '智能换脸' : '款式上身'}：参考图顺序=[图1${isFaceSwap ? '原模特底图' : '衣服款式'}, 图2${isFaceSwap ? '目标人脸' : '模特底图'}], 模型=${task.model}, family=` +
              `${dualIsOpenAIImage ? 'openai-edits' : dualIsGoogle ? 'google-chat' : dualIsVolc ? 'volc-gen' : dualIsGrok ? 'grok-edits' : dualIsWan ? 'wan-chat' : 'generic'}`);
          }

          // 双槽核心兜底：无论用户输入长/短提示词，都在前面追加结构化参考图角色说明，
          // 明确"图1=衣服款式、图2=模特底图、以图2为底图换衣"，避免用户短提示词导致模型张冠李戴。
          // 图片顺序已保证：imageEditBase64List[0]=衣服(图1)，[1]=模特(图2)。
          buildDualSlotInstruction = (): string => {
            if (!isDualSlotTryon) return '';
            // 智能换脸场景：图1=原模特底图，图2=目标人脸
            if (isFaceSwap) {
              if (dualIsGrok) {
                return `[<IMAGE_0>=底图，<IMAGE_1>=目标人脸。以 <IMAGE_0> 为底图，除面部五官和脸型轮廓外每个像素原样保留不重绘不调色；唯一修改区域：眼睛、眉毛、鼻子、嘴唇、脸型轮廓、下颌线、颧骨、面部骨骼结构精确匹配 <IMAGE_1>；其他全部像素级不变。]\n\n用户提示词：`;
              }
              return `[参考图1=底图，参考图2=目标人脸。以参考图1为底图，除面部五官和脸型轮廓外，图1的每一个像素都必须原样保留，不得重绘、不得调色、不得修改任何细节。唯一允许的修改区域：面部五官和脸型轮廓——眼睛、眉毛、鼻子、嘴唇、脸型轮廓、下颌线、颧骨位置、面部骨骼结构，全部精确匹配图2的人脸特征。以下内容必须像素级保持图1原样：发际线、额头、头发、颈部、胸口、手臂、手部、服装、背景、灯光、阴影、肤色。换脸后面部肤色必须和图1颈部肤色完全一致，无缝衔接无色差。禁止重绘面部以外任何区域，禁止调整全局色调，禁止美化，禁止改变任何细节。]\n\n用户提示词：`;
            }
            // AI换背景场景：图1=原图（人物/商品），图2=背景图
            if (isBgSwap) {
              if (dualIsGrok) {
                return `[<IMAGE_0>=原图（含人物/商品），<IMAGE_1>=背景图。严格保持 <IMAGE_0> 主体（面部、发型、肤色、服装、姿势）每个像素不变，不得调色不得重绘；仅将背景替换为 <IMAGE_1> 的场景，主体边缘自然融合。]\n\n用户提示词：`;
              }
              return `[参考图1=原图（含人物/商品），参考图2=背景图。严格保持参考图1主体（面部、五官、发型、肤色、服装颜色/图案/材质、姿势、手部、配饰）每一个像素完全不变，不得调色、不得重绘、不得改变任何细节和颜色；仅将参考图1的背景替换为参考图2的背景场景。主体与新背景之间边缘自然融合，主体本身的颜色和光影必须与参考图1完全一致，不得因新背景而偏色。]\n\n用户提示词：`;
            }
            // 服装改色场景：图1=原图，图2=色图（或无图2仅用颜色代码）
            if (isBaseColor) {
              return `[参考图1=原图（含人物和服装）。严格保持参考图1中除服装颜色外的每一个像素完全不变：人物面部、五官、发型、肤色、姿势、手部、配饰、背景、灯光、阴影全部原样保留，不得重绘、不得调色、不得变形。唯一允许修改的区域：服装本身的颜色——只改衣服的颜色，衣服的款式、版型、面料纹理、图案、褶皱、光影全部与参考图1一致。如果有参考图2，只取参考图2的颜色值，不要参考图2的款式和人物。]\n\n用户提示词：`;
            }
            // 面料上身场景：图1=面料/图案，图2=款式底图；按部位细分（full/top/bottom/inner）
            if (isFabric) {
              const fType = task.tryonType || 'full';
              const fMap: Record<string, string> = {
                full: '将参考图1中的面料纹理、图案、印花完整应用到参考图2服装的整件服装表面，只替换服装的面料/图案，服装的款式、版型、结构、轮廓、尺寸完全不变',
                top: '只将参考图1中的面料纹理、图案、印花应用到参考图2模特的上装（上身衣服）表面，上装的版型、结构、轮廓完全不变，下装、人体、场景背景、灯光等其余部分完全保持参考图2原样',
                bottom: '只将参考图1中的面料纹理、图案、印花应用到参考图2模特的下装（裤子/裙子）表面，下装的版型、裤长/裙长完全不变，上装、人体、场景背景、灯光等其余部分完全保持参考图2原样',
                inner: '只将参考图1中的面料纹理、图案、印花应用到参考图2模特的内搭衣服表面，内搭的版型、结构、轮廓完全不变，外套、下装、人体、场景背景、灯光等其余部分完全保持参考图2原样',
              };
              const fAction = fMap[fType] || fMap.full;
              if (dualIsGrok) {
                return `[<IMAGE_0>=面料/图案图，<IMAGE_1>=服装款式底图（模特穿着图）。以 <IMAGE_1> 为底图，严格保持其服装的款式、版型、结构、轮廓、尺寸以及人体、背景完全不变，${fAction}，面料贴合版型自然垂坠，褶皱处图案跟随变形自然，无生硬贴图感。]\n\n用户提示词：`;
              }
              return `[参考图1=面料/图案图，参考图2=服装款式底图（模特穿着图）。以参考图2为底图，严格保持参考图2服装的款式、版型、结构、轮廓、尺寸以及人体、背景完全不变，${fAction}，面料贴合版型自然垂坠，褶皱处图案跟随变形自然，无缝衔接，无生硬贴图感，商业设计预览质感。]\n\n用户提示词：`;
            }
            // 款式上身场景：根据换装类型调整描述
            const tryonType = task.tryonType || 'clothes';
            const typeMap: Record<string, { item: string; itemLabel: string; action: string }> = {
              clothes: { item: '服装', itemLabel: '衣服款式图（平铺/挂拍单品）', action: '穿到' },
              pants: { item: '裤子', itemLabel: '裤子款式图', action: '穿到' },
              inner: { item: '内搭', itemLabel: '内搭款式图', action: '穿到' },
              skirt: { item: '裙子', itemLabel: '裙子款式图', action: '穿到' },
              accessory: { item: '配饰', itemLabel: '配饰图（包/帽/围巾/首饰）', action: '佩戴到' },
              shoes: { item: '鞋子', itemLabel: '鞋子款式图', action: '穿到' },
            };
            const t = typeMap[tryonType] || typeMap.clothes;
            if (dualIsGrok) {
              return `[<IMAGE_0>=${t.itemLabel}，<IMAGE_1>=模特照片（底图）。以 <IMAGE_1> 为底图，严格保持其模特的面部、五官、发型、身材、姿势、肤色与拍摄场景、灯光完全不变，不得更换模特或重新生成人物；仅将 <IMAGE_0> 中的${t.item}（颜色、图案、材质、版型）${t.action} <IMAGE_1> 模特身上，自然贴合垂坠，光影与 <IMAGE_1> 一致。]\n\n用户提示词：`;
            }
            // Gemini/Nano Banana：多模态对话模型，需要比 gpt 更明确、结构化的指令，否则会自行重绘/改色/换人
            if (dualIsGoogle) {
              return `这是一张"图1（${t.itemLabel}）"和一张"图2（模特照片底图）"。你的任务只有一个：把图1中的${t.item}${t.action}图2的模特身上，然后原样输出图2这张模特照片，只改变他身上的这一件${t.item}。

必须做到：
1. 以图2为底图，图2模特的每一处都原样保留：面部五官、发型、身材、姿势、肤色、皮肤颜色、手上动作、鞋、以及背景、场景、光线、色调，全部一个像素都不要改。
2. 图2模特的皮肤颜色必须与图2完全一致，禁止偏色、禁止泛红、禁止变色。
3. 背景的颜色和光影必须与图2完全一致，禁止改背景、禁止给背景换色、禁止添加新背景元素。
4. 只把图1里那件${t.item}的颜色、图案、材质、版型照搬穿到图2模特对应部位，衣服要自然贴合身体、垂坠自然、褶皱和光影跟随身体。
5. 这是换装，不是重绘。禁止把图2模特画成另一个人、禁止换脸、禁止改变身材、禁止给皮肤上色、禁止调整整体色调。

最终只输出图2被换上图1衣服后的这一张完整照片。`;
            }
            return `[参考图1=${t.itemLabel}，参考图2=模特底图。以参考图2为底图，保持参考图2模特的面部、五官、发型、身材、姿势、肤色与场景背景、灯光完全不变，不得更换模特或重新生成人物；仅将参考图1中的${t.item}（颜色、图案、材质、版型）${t.action}参考图2模特身上，保持细节不变，自然贴合垂坠，光影与参考图2一致。]\n\n用户提示词：`;
          };

          // 色彩保真：根据 task.colorLevel/colorScope/colorIntensity 生成防偏色指令后缀
          buildColorPreserveSuffix = (): string => {
            const level = task.colorLevel;
            if (!level) return '';
            const scope = task.colorScope || [];
            const intensity = task.colorIntensity ?? 75;
            const levelText = level === 'ultra' ? '极致还原' : level === 'high' ? '高保真' : '标准';
            // 换背景场景（图1=人物原图，图2=背景图）：色彩保真文案必须围绕"人物参照图1、背景参照图2"编写，
            // 避免通用文案（"肤色与参考图2一致"）误导模型把背景图当主体重绘
            if (isBgSwap) {
              const bgScopeMap: Record<string, string> = {
                clothes: '保持图1人物所穿服装的颜色、图案、材质完全不变，禁止偏色、变色、褪色',
                skin: '保持图1人物肤色自然真实，与图1原图完全一致，禁止偏色、过曝、苍白、泛红',
                bg: '保持图2背景的颜色、色调、明暗与图2原图完全一致，禁止偏色、变色',
                light: '保持图1原拍摄光线色温，禁止色温漂移、过度偏暖或偏冷',
                wb: '白平衡中性准确，禁止色偏、滤镜色、饱和度异常',
                nored: '禁止整体偏红、泛红、红色色温漂移、面部潮红，保持中性白平衡，画面不得偏暖红',
              };
              const bgParts: string[] = [];
              if (scope.length > 0) {
                scope.forEach(s => { if (bgScopeMap[s]) bgParts.push(bgScopeMap[s]); });
              } else {
                bgParts.push(bgScopeMap.skin!, bgScopeMap.bg!);
              }
              if (bgParts.length === 0) return '';
              return `\n\n【色彩保真·${levelText}】${bgParts.join('；')}。整体色彩还原度${intensity}%，禁止色彩漂移、滤镜化。`;
            }
            const scopeMap: Record<string, string> = {
              clothes: '严格保持参考图1服装的原始颜色、色相、饱和度、明度完全不变，禁止偏红、偏黄、偏绿、偏蓝、褪色、变色、色偏',
              skin: '模特肤色保持自然真实，与参考图2一致，禁止偏色、过曝、苍白、色偏',
              bg: '背景颜色与光线色调与参考图2一致，禁止偏色',
              light: '保持原拍摄光线色温，禁止色温漂移、过度偏暖或偏冷',
              wb: '白平衡中性准确，禁止色偏、滤镜色、饱和度异常',
              nored: '禁止整体偏红、泛红、红色色温漂移、面部潮红，保持中性白平衡，画面不得偏暖红',
            };
            const parts: string[] = [];
            if (scope.length > 0) {
              scope.forEach(s => { if (scopeMap[s]) parts.push(scopeMap[s]); });
            } else {
              parts.push(scopeMap.clothes!, scopeMap.skin!);
            }
            if (task.lockClothesHue) {
              parts.push('服装色相对比参考图1严格锁定，色相偏移不超过3度，不得偏色');
            }
            if (parts.length === 0) return '';
            return `\n\n【色彩保真·${levelText}】${parts.join('；')}。整体色彩还原度${intensity}%，禁止色彩漂移、滤镜化。`;
          };

          // eslint-disable-next-line no-console
          logger.info(`${debugPrefix} 🖼️ 全部 ${imageEditFiles.length} 张参考图处理完成`);
        } catch (e) {
          // eslint-disable-next-line no-console
          logger.error(`${debugPrefix} ❌ 参考图处理失败:`, String(e));
          isImageEditMode = false;
        }
      }

      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 生成模式:`, String(isImageEditMode ? '🖼️ 图生图模式（有参考图）' : '📝 文生图模式（无参考图）'));
      if (isImageEditMode && imageEditFiles.length > 0) {
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} 参考图文件列表:`, JSON.stringify(imageEditFiles.map((f, i) => `[${i + 1}] ${f.name} (${(f.size / 1024).toFixed(1)}KB, ${f.type})`)));
        // gpt-image-2.6 专属：官方限制单张 ≤15MB、合计 ≤50MB、仅 JPEG/PNG/WebP，超限会 400 且已计费
        if (presetKey === 'gpt-image-2.6-flare' || presetKey === 'gpt-image-2.6-sunburst') {
          const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];
          let totalBytes = 0;
          for (const f of imageEditFiles) totalBytes += f.size;
          const badMime = imageEditFiles.find(f => !allowedMimes.includes(f.type));
          if (badMime) {
            throw new Error(`参考图 ${badMime.name} 格式为 ${badMime.type || '未知'}，gpt-image-2.6 仅支持 JPEG/PNG/WebP。请另存为标准 PNG/JPEG 后重试。`);
          }
          const tooBig = imageEditFiles.find(f => f.size > 15 * 1024 * 1024);
          if (tooBig) {
            throw new Error(`参考图 ${tooBig.name} 为 ${(tooBig.size / 1024 / 1024).toFixed(1)}MB，超过官方单张 15MB 限制。`);
          }
          if (totalBytes > 50 * 1024 * 1024) {
            throw new Error(`参考图合计 ${(totalBytes / 1024 / 1024).toFixed(1)}MB，超过官方单次 50MB 限制，请减少张数。`);
          }
        }
      }

      // ===== 调试日志 Step 3: 请求体 =====
      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 请求体 (body):`, JSON.stringify(body, null, 2));

      // 拼接请求 URL（尝试多种路径，提高兼容性）—— 图生图模式优先 edits
      const rawBaseUrl = apiConfig.baseUrl.replace(/\/+$/, '');
      // 检查 baseUrl 是否已经包含 /v1 后缀，避免重复拼接导致 /v1/v1/xxx
      const hasV1Suffix = /\/v1$/.test(rawBaseUrl);
      const baseWithoutV1 = rawBaseUrl.replace(/\/v1$/, '');
      // 构建 endpoints 列表（按优先级排序）
      const endpoints: string[] = [];
      if (isImageEditMode) {
        // 图生图模式：根据配置的 imageEditMode 选择策略
        const mode = apiConfig.imageEditMode || 'auto';
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} 🖼️ 图生图模式: ${mode}`);

        const buildEditEndpoints = (): string[] => {
          if (hasV1Suffix) {
            return [
              `${rawBaseUrl}/images/edits`,
              `${baseWithoutV1}/v1/images/edits`,
            ];
          }
          return [
            `${rawBaseUrl}/v1/images/edits`,
            `${rawBaseUrl}/images/edits`,
          ];
        };

        const buildGenEndpoints = (): string[] => {
          if (hasV1Suffix) {
            return [
              `${rawBaseUrl}/images/generations`,
              `${baseWithoutV1}/v1/images/generations`,
            ];
          }
          return [
            `${rawBaseUrl}/v1/images/generations`,
            `${rawBaseUrl}/images/generations`,
          ];
        };

        const buildVarEndpoints = (): string[] => {
          if (hasV1Suffix) {
            return [
              `${rawBaseUrl}/images/variations`,
              `${baseWithoutV1}/v1/images/variations`,
            ];
          }
          return [
            `${rawBaseUrl}/v1/images/variations`,
            `${rawBaseUrl}/images/variations`,
          ];
        };

        const buildChatEndpoints = (): string[] => {
          if (hasV1Suffix) {
            return [
              `${rawBaseUrl}/chat/completions`,
              `${baseWithoutV1}/v1/chat/completions`,
            ];
          }
          return [
            `${rawBaseUrl}/v1/chat/completions`,
            `${rawBaseUrl}/chat/completions`,
          ];
        };

        if (mode === 'edits') {
          endpoints.push(...buildEditEndpoints());
        } else if (mode === 'generations') {
          endpoints.push(...buildGenEndpoints());
        } else if (mode === 'variations') {
          endpoints.push(...buildVarEndpoints());
        } else if (mode === 'chat') {
          endpoints.push(...buildChatEndpoints());
        } else if (isDualSlotTryon) {
          // 双槽款式上身：按各模型家族原生多图参考能力选首选端点（研究结论：）
          // - gpt-image：/images/edits 多图 formdata（重复 append image，第1张=底图）
          // - Nano Banana/Gemini：/chat/completions 多模态（交错图标签）
          // - 火山 Seedream：/images/generations + 顶层 image 数组
          // - Grok：/images/edits JSON images 数组；Wan：多模态 chat
          if (dualIsGoogle) {
            // Google/Nano Banana：走 generations 端点 + size 像素（2026-10-12 备份 5c7df2b 用户确认能出 2K/4K）。
            // 注意：chat/completions 多模态下该中转忽略一切尺寸字段、强制输出 1K(896×1200)，故不能用 chat。
            // 双槽 generations 多图 images 数组能将图1款式+图2模特都传给上游（昨天实测结果正确）。
            endpoints.push(buildGenEndpoints()[0]);
          } else if (dualIsVolc) {
            endpoints.push(buildGenEndpoints()[0]);
          } else if (dualIsOpenAIImage) {
            endpoints.push(buildEditEndpoints()[0]);
          } else if (dualIsGrok) {
            endpoints.push(buildEditEndpoints()[0]);
          } else if (dualIsWan) {
            endpoints.push(buildChatEndpoints()[0]);
          } else {
            endpoints.push(buildEditEndpoints()[0]);
          }
          // eslint-disable-next-line no-console
          logger.info(`${debugPrefix} 👕 双槽端点策略：${endpoints.map(e => e.split('/v1/').pop() || e.split('/').pop()).join(' → ')}`);
        } else {
          // auto：根据模型类型决定优先顺序（修复：此前只计算 presetKey 未向 endpoints 添加任何端点，
          // 导致图生图端点数组为空、请求从未发出，报"所有图生图端点均不可用"）
          const presetKeyForEndpoint = matchModelPresetKey(task.model);
          const presetLower = (presetKeyForEndpoint || '').toLowerCase();
          const isGptImage = presetLower.includes('gpt-image');
          const isChatModel = presetLower.includes('grok') || presetLower.includes('gemini') || presetLower.includes('nano-banana');
          // 火山即梦/Seedream 系（jimeng-5.0 / seedream-5.0-*）：官方图生图为 /images/generations（GenerateImages），
          // size 支持 2K/4K 像素。edits 端点不识别 4K 像素，会把尺寸降档（如 3520×4704 被降为 2048×2048 1:1）。
          const isVolcImage = presetLower.includes('jimeng') || presetLower.includes('seedream');
          if (isDualSlotTryon) {
            // 双槽功能（换脸/款式上身/换背景）：只试首选端点一个URL，避免多端点探测扣费
            endpoints.push(buildEditEndpoints()[0]);
          } else if (isGptImage) {
            // OpenAI gpt-image 系：图生图标准端点为 /images/edits
            endpoints.push(buildEditEndpoints()[0]);
          } else if (isChatModel) {
            // 多模态 chat 模型：Grok 走 chat 端点；
            // Gemini/Nano Banana 图生图改走 generations + size 像素（chat 下中转忽略尺寸强制 1K）
            const isGeminiLike = presetLower.includes('gemini') || presetLower.includes('nano-banana');
            if (isGeminiLike) {
              endpoints.push(buildGenEndpoints()[0]);
            } else {
              endpoints.push(buildChatEndpoints()[0]);
            }
          } else if (isVolcImage) {
            // 火山即梦/Seedream：走 generations 端点 + size 像素（支持 2K/4K，不降档）
            endpoints.push(buildGenEndpoints()[0]);
          } else {
            // 其他模型：edits 端点
            endpoints.push(buildEditEndpoints()[0]);
          }
        }
        } else {
          // 文生图模式：只试一个端点，避免多端点探测扣费
          if (hasV1Suffix) {
            endpoints.push(`${rawBaseUrl}/images/generations`);
          } else {
            endpoints.push(`${rawBaseUrl}/v1/images/generations`);
          }
        }

      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 原始 baseUrl:`, String(rawBaseUrl));
      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 是否含 /v1 后缀:`, String(hasV1Suffix));
      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 将尝试的 endpoints:`, String(endpoints));

      // ===== 成功配置缓存：有缓存时直接用，跳过端点和变体探测 =====
      // 按图生图 / 文生图分别缓存，避免互相混淆
      // 改色+用户蒙版：mask 仅在 edits 端点支持（generations 不支持 mask 且大 base64 易触发服务端断连），
      // 必须强制走 edits，禁用一切端点/策略缓存，否则蒙版失效并可能重复扣费
      const forceEditsForMask = (task.featureId === 'design-recolor' || _isGpt26Task) && task.maskEnabled && !!task.maskDataUrl;
      const cacheEndpointKey = isImageEditMode ? 'cachedImageEndpoint' : 'cachedTextEndpoint';
      const cacheFailuresKey = isImageEditMode ? 'cachedImageEndpointFailures' : 'cachedTextEndpointFailures';
      const cachedEndpointUrl = isImageEditMode ? apiConfig.cachedImageEndpoint : apiConfig.cachedTextEndpoint;
      const cachedFailures = isImageEditMode ? (apiConfig.cachedImageEndpointFailures ?? 0) : (apiConfig.cachedTextEndpointFailures ?? 0);
      const hasEndpointCache = !!cachedEndpointUrl && cachedFailures < 2;

      const effectiveEndpoints: string[] = [];
      // 双槽款式上身 / 改色带蒙版：跳过单图端点缓存，强制按双图/蒙版策略走 edits，
      // 避免单图成功形状与双图/mask 不匹配、或缓存把蒙版带到不支持的 generations
      if (!isDualSlotTryon && !forceEditsForMask && hasEndpointCache && cachedEndpointUrl) {
        // 端点规范化：旧版本可能缓存了单数 /images/edit，自动转为复数 /images/edits
        let normalizedEndpoint = cachedEndpointUrl;
        if (normalizedEndpoint.endsWith('/images/edit') && !normalizedEndpoint.endsWith('/images/edits')) {
          normalizedEndpoint = normalizedEndpoint.replace(/\/images\/edit$/, '/images/edits');
          logger.info(`${debugPrefix} 🔧 缓存端点已规范化: ${cachedEndpointUrl} → ${normalizedEndpoint}`);
        }
        effectiveEndpoints.push(normalizedEndpoint);
        logger.info(`${debugPrefix} 💾 使用缓存端点 [${isImageEditMode ? '图生图' : '文生图'}]:`, String(normalizedEndpoint));
      } else {
        effectiveEndpoints.push(...endpoints);
      }

      let images: string[] = [];
      let triedEndpoints = 0;
      let successEndpoint = '';
      let successVariantBody: Record<string, unknown> | null = null;
      // 记录主请求实际成功的图生图配置（补齐时使用，确保配置一致）
      let successFieldName = '';
      let successMode = '';
      let successExtraParams: Record<string, string> = {};

      // output_format → 真实 mime（仅 2.6 会用到非 png 值，其他模型恒为 png，行为不变）
      const b64MimeForOutputFormat = (fmt: unknown): string => {
        const f = String(fmt || 'png').toLowerCase();
        if (f === 'gif') return 'image/gif';
        if (f === 'jpeg') return 'image/jpeg';
        if (f === 'webp') return 'image/webp';
        if (f === 'svg') return 'image/svg+xml';
        return 'image/png';
      };

      // ===== 统一图片结果解析函数 =====
      // 支持 OpenAI / images/edits / chat/completions 等多种响应格式
      // b64Mime：上游返回 base64 时按请求的 output_format 标注真实 mime，
      // 否则 GIF/WebP/JPEG 会被统一写成 image/png，浏览器与下载器拿不到真实格式（GIF 也就不动）
      const parseImagesFromResponse = (resp: unknown, b64Mime: string = 'image/png'): string[] => {
        const result: string[] = [];
        if (!resp || typeof resp !== 'object') return result;
        const obj = resp as Record<string, any>;

        // 格式1: { data: [{ url, b64_json, revised_prompt }, ...] }  (OpenAI 标准)
        if (Array.isArray(obj.data)) {
          for (const item of obj.data) {
            if (item?.url) result.push(item.url);
            else if (item?.b64_json) result.push(`data:${b64Mime};base64,${item.b64_json}`);
            else if (typeof item === 'string') result.push(item);
          }
        }

        // 格式2: { images: [url|{url}|{b64_json}, ...] }
        if (result.length === 0 && Array.isArray(obj.images)) {
          for (const img of obj.images) {
            if (typeof img === 'string') result.push(img);
            else if (img?.url) result.push(img.url);
            else if (img?.b64_json) result.push(`data:${b64Mime};base64,${img.b64_json}`);
          }
        }

        // 格式3: { output.results } / { results } / { items } / { list } / { image_list }
        if (result.length === 0) {
          const nestedKeys = ['output', ''];
          const arrKeys = ['results', 'items', 'list', 'image_list', 'data'];
          for (const nest of nestedKeys) {
            const container = nest ? (obj[nest] as Record<string, any> | undefined) : obj;
            if (!container || typeof container !== 'object') continue;
            for (const key of arrKeys) {
              const arr = container[key];
              if (Array.isArray(arr) && arr.length > 0) {
                for (const img of arr) {
                  if (typeof img === 'string') result.push(img);
                  else if (img?.url) result.push(img.url);
                  else if (img?.b64_json) result.push(`data:${b64Mime};base64,${img.b64_json}`);
                }
                if (result.length > 0) break;
              }
            }
            if (result.length > 0) break;
          }
        }

        // 格式4: chat/completions 多模态 { choices: [{ message: { content: [...] | "string" } }] }
        if (result.length === 0 && Array.isArray(obj.choices)) {
          for (const choice of obj.choices) {
            const content = choice?.message?.content;
            if (Array.isArray(content)) {
              for (const part of content) {
                if (part?.image_url?.url) result.push(part.image_url.url);
                else if (part?.image_file?.url) result.push(part.image_file.url);
                else if (part?.image?.b64_json) result.push(`data:${b64Mime};base64,${part.image.b64_json}`);
              }
            } else if (typeof content === 'string') {
              // content 是字符串：用正则提取所有 http(s) 图片URL
              const urlMatches = content.match(/https?:\/\/[^\s\)\]"']+\.(?:png|jpg|jpeg|webp|gif|bmp)[^\s\)\]"']*/gi);
              if (urlMatches) {
                for (const url of urlMatches) {
                  if (!result.includes(url)) result.push(url);
                }
              }
            }
          }
        }

        // 格式5: 根对象本身是字符串数组
        if (result.length === 0 && Array.isArray(obj) && typeof obj[0] === 'string') {
          return obj as string[];
        }

        // 格式6: { data: { images: [...] } } / { images: { url: ..., ... } } 更深层嵌套
        if (result.length === 0) {
          const deepFind = (node: unknown, depth: number): string[] => {
            if (depth > 5 || !node || typeof node !== 'object') return [];
            const found: string[] = [];
            const objNode = node as Record<string, any>;
            // 常见图片字段名
            const imageFieldKeys = ['url', 'image_url', 'imageUrl', 'b64_json', 'b64Json', 'base64', 'img', 'src'];
            for (const key of Object.keys(objNode)) {
              const val = objNode[key];
              if (Array.isArray(val)) {
                for (const item of val) {
                  if (typeof item === 'string' && (item.startsWith('http') || item.startsWith('data:image'))) {
                    found.push(item);
                  } else if (item && typeof item === 'object') {
                    found.push(...deepFind(item, depth + 1));
                  }
                }
                if (found.length > 0) break;
              } else if (val && typeof val === 'object') {
                if (imageFieldKeys.some(k => val[k] && (typeof val[k] === 'string'))) {
                  for (const k of imageFieldKeys) {
                    if (val[k] && typeof val[k] === 'string') {
                      const v = val[k];
                      if (v.startsWith('http') || v.startsWith('data:image')) {
                        if (k === 'b64_json' || k === 'b64Json' || k === 'base64') {
                          found.push(`data:${b64Mime};base64,${v}`);
                        } else {
                          found.push(v);
                        }
                      }
                    }
                  }
                }
                if (found.length === 0) {
                  found.push(...deepFind(val, depth + 1));
                }
              }
            }
            return found;
          };
          const deep = deepFind(obj, 0);
          if (deep.length > 0) result.push(...deep);
        }

        // 去重（同一响应可能被多个格式匹配到相同图片）
        const seen = new Set<string>();
        const deduped: string[] = [];
        for (const url of result) {
          if (!seen.has(url)) {
            seen.add(url);
            deduped.push(url);
          }
        }

        return deduped;
      };

      // ===== 请求体降级阶梯 / 标准尺寸降级：已移至 src/lib/api/requestUtils.ts =====
      const bodyVariants = buildBodyVariants(body);
      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} 将尝试 ${bodyVariants.length} 种请求体降级方案:`, String(bodyVariants.map(v => v.label)));

      let endpointSucceeded = false;

      // ===== 全并发快路径（图生图多张，且该渠道参数已被缓存验证） =====
      // 为什么：同一渠道的 edits 形状（endpoint/format/field）一旦验证过就稳定，多张时再用"第 1 张探路"纯属白等。
      // 这里直接把 N 张同时发出去，总耗时≈单张；若全部失败则自动回落到下面的探路主流程，安全性不丢。
      // 【隔离边界】只处理 edits/formdata 单图策略；gemini/volc 双槽、带蒙版改色、追加模式一律不走快路径。
      const cachedStratForPrefetch = apiConfig.cachedImageEditStrategy;
      const cfgForPrefetch = apiConfig; // 闭包捕获（TS 在嵌套函数里无法缩窄 nullable）
      const prefetchCount = task.imageCount || 1;
      if (
        !append &&
        isImageEditMode &&
        imageEditFiles.length > 0 &&
        prefetchCount > 1 &&
        !isDualSlotTryon &&
        !forceEditsForMask &&
        !isInpaintModel &&
        cachedStratForPrefetch &&
        (apiConfig.cachedImageEditStrategyFailures || 0) < 3 &&
        cachedStratForPrefetch.endpointType === 'edits' &&
        cachedStratForPrefetch.format === 'formdata' &&
        !(cachedStratForPrefetch.extraParams && cachedStratForPrefetch.extraParams.__useMask === 'true')
      ) {
        const cachedEp = apiConfig.cachedImageEndpoint || '';
        const prefetchEndpoint = cachedEp.includes('/images/edits')
          ? cachedEp
          : endpoints.find(e => e.includes('/images/edits')) || '';
        if (prefetchEndpoint) {
          const prefetchField = cachedStratForPrefetch.fieldName || 'image';
          const prefetchExtra = cachedStratForPrefetch.extraParams || {};
          let prefetchPrompt = String(task.prompt || '');
          const pfDualInstr = buildDualSlotInstruction();
          if (pfDualInstr) {
            prefetchPrompt = pfDualInstr + prefetchPrompt;
          } else if (imageEditFiles.length > 1) {
            const pfLabels = Array.from({ length: imageEditFiles.length }, (_, k) => `参考图${k + 1}`).join('、');
            prefetchPrompt = `[共 ${imageEditFiles.length} 张参考图：${pfLabels}，按顺序排列]\n${prefetchPrompt}`;
          }
          const pfColorSuffix = buildColorPreserveSuffix();
          if (pfColorSuffix) prefetchPrompt += pfColorSuffix;

          const pfConc = Math.min(width * height >= 3000000 ? 2 : 3, prefetchCount);
          logger.info(`${debugPrefix} ⚡ 缓存策略命中 → 全并发：${prefetchCount} 张同时发出（edits/${prefetchField}，并发 ${pfConc}）`);
          let pfCursor = 0;
          const pfRun = async () => {
            while (pfCursor < prefetchCount) {
              const pfIdx = pfCursor++;
              try {
                const fd = new FormData();
                imageEditFiles.forEach((f) => fd.append(prefetchField, f, f.name));
                fd.append('prompt', prefetchPrompt);
                fd.append('model', String(body.model || ''));
                fd.append('n', '1');
                if (body.size) fd.append('size', String(body.size));
                if (body.quality) fd.append('quality', String(body.quality));
                if (body.negative_prompt) fd.append('negative_prompt', String(body.negative_prompt));
                if (body.background) fd.append('background', String(body.background));
                if (body.complexity) fd.append('complexity', String(body.complexity));
                if (body.output_format) fd.append('output_format', String(body.output_format));
                if (body.output_compression !== undefined) fd.append('output_compression', String(body.output_compression));
                // gpt-image 系官方 edits 不接受 strength，只有非 gpt-image 的多参考图场景才带
                if (imageEditFiles.length > 1 && !modelLower.includes('gpt-image')) {
                  fd.append('strength', String(cfgForPrefetch.imageEditStrength ?? 0.75));
                }
                for (const [k, v] of Object.entries(prefetchExtra)) {
                  if (k.startsWith('__')) continue;
                  fd.append(k, v);
                }
                const res = await fetchWithTimeout(prefetchEndpoint, {
                  method: 'POST',
                  mode: 'cors',
                  headers: { 'Authorization': `Bearer ${cfgForPrefetch.apiKey}`, 'Accept': 'application/json' },
                  body: fd,
                });
                const text = await res.text();
                if (!res.ok) {
                  logger.warn(`${debugPrefix} ⚡ 快路径 [${pfIdx + 1}/${prefetchCount}] 失败: HTTP ${res.status} ${String(text).slice(0, 300)}`);
                  continue;
                }
                let data: any = null;
                try { data = JSON.parse(text); } catch { /* ignore */ }
                const parsed = parseImagesFromResponse(data, b64MimeForOutputFormat(body.output_format));
                if (parsed.length > 0) {
                  images.push(...parsed);
                  successEndpoint = prefetchEndpoint;
                  successFieldName = prefetchField;
                  successMode = 'edits/formdata';
                  pushPartialResults(images);
                  logger.info(`${debugPrefix} ⚡ 快路径 [${pfIdx + 1}/${prefetchCount}] 成功 ${parsed.length} 张（已即时显示）`);
                } else {
                  logger.warn(`${debugPrefix} ⚡ 快路径 [${pfIdx + 1}/${prefetchCount}] 成功但未解析到图片，原文前400字:`, String(text).slice(0, 400));
                }
              } catch (e) {
                logger.warn(`${debugPrefix} ⚡ 快路径 [${pfIdx + 1}/${prefetchCount}] 异常:`, String(e));
              }
            }
          };
          await Promise.all(Array.from({ length: pfConc }, () => pfRun()));
          if (images.length > 0) {
            endpointSucceeded = true;
            logger.info(`${debugPrefix} ⚡ 全并发完成：${images.length}/${prefetchCount} 张成功`);
          } else {
            images = [];
            logger.info(`${debugPrefix} ⚡ 全并发全部失败，回落到探路流程`);
          }
        }
      }

      // 外层：遍历 endpoint（有缓存时只有 1 个）
      for (const endpoint of effectiveEndpoints) {
        if (endpointSucceeded) break; // 快路径已拿到图片，跳过探路
        triedEndpoints++;
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} 📡 尝试端点 [${triedEndpoints}/${endpoints.length}]:`, String(endpoint));

        // 内层：对每个 endpoint 尝试多种请求体变体（降级阶梯）
        for (let vi = 0; vi < bodyVariants.length; vi++) {
          const variant = bodyVariants[vi];
          // eslint-disable-next-line no-console
          logger.info(`${debugPrefix}   🧪 请求体变体 [${vi + 1}/${bodyVariants.length}]: ${variant.label}`);
          // eslint-disable-next-line no-console
          logger.info(`${debugPrefix}   请求体:`, JSON.stringify(variant.body, null, 2));

          try {
            let requestBody: BodyInit = JSON.stringify(variant.body);
            const requestHeaders: Record<string, string> = {
              'Authorization': `Bearer ${apiConfig.apiKey}`,
              'Accept': 'application/json',
            };

            // 图生图模式：按优先级尝试多种方式
            // 优先级：generations(JSON base64) → generations(FormData) → chat多模态 → edits+mask → edits → variations
            const isImagesEndpoint =
              endpoint.includes('/images/edit') ||
              endpoint.includes('/images/edits') ||
              endpoint.includes('/images/variations') ||
              endpoint.includes('/images/variation') ||
              endpoint.includes('/images/generations');
            const isChatEndpoint = endpoint.includes('/chat/completions');
            const useImageEditFlow = isImageEditMode && (isImagesEndpoint || isChatEndpoint) && imageEditFiles.length > 0;

            let fieldResult: { res: Response; responseText: string } | null = null;
            let succeededFieldName = '';
            let succeededMode = '';
            let succeededExtraParams: Record<string, string> = {};

            if (useImageEditFlow) {
              // ========== 图生图：构建尝试策略（按优先级排序）==========
              type ImageEditAttempt = {
                label: string;
                mode: string;
                format: 'formdata' | 'json' | 'chat';
                fieldName: string;
                extraParams: Record<string, string>;
              };
              const attempts: ImageEditAttempt[] = [];

              const isGenEndpoint = endpoint.includes('/images/generations');
              const isVarEndpoint = endpoint.includes('/images/variations');
              const isEditEndpoint = endpoint.includes('/images/edit');
              const strength = (apiConfig.imageEditStrength ?? 0.75).toString();

              const cachedStrategy = apiConfig.cachedImageEditStrategy;
              const hasValidCache = !!cachedStrategy && (apiConfig.cachedImageEditStrategyFailures || 0) < 3;

              // 如果有缓存且命中当前端点类型，直接用缓存策略（只尝试1种，加速）
              // 双槽款式上身：跳过策略缓存，按家族原生双图形状重新探测（单图成功形状≠双图形状）
              // 改色带蒙版：mask 只在 edits 支持，跳过策略缓存强制走 edits
              let useCacheStrategy = false;
              if (!isDualSlotTryon && !forceEditsForMask && hasValidCache && cachedStrategy) {
                const cacheEndpointType = cachedStrategy.endpointType;
                if (
                  (cacheEndpointType === 'generations' && isGenEndpoint) ||
                  (cacheEndpointType === 'edits' && isEditEndpoint) ||
                  (cacheEndpointType === 'variations' && isVarEndpoint) ||
                  (cacheEndpointType === 'chat' && isChatEndpoint)
                ) {
                  useCacheStrategy = true;
                  // eslint-disable-next-line no-console
                  logger.info(`${debugPrefix}   💾 使用缓存策略: ${cachedStrategy.endpointType}/${cachedStrategy.format}, ` +
                    `field=${cachedStrategy.fieldName}`);
                }
              }

              if (useCacheStrategy && cachedStrategy) {
                // chat 模型（nano-banana/gemini/grok）图生图必须用 messages 多模态；
                // 历史缓存的 chat/json（顶层 prompt + image_url + response_format）不适配服务端，强制转 chat 多模态
                const chatPresetLower = String(matchModelPresetKey(task.model) || '').toLowerCase();
                const isChatModelPreset = chatPresetLower.includes('gemini') || chatPresetLower.includes('nano-banana') || chatPresetLower.includes('grok');
                if (isChatModelPreset && (cachedStrategy.endpointType || '').includes('chat')) {
                  attempts.push({
                    label: `缓存策略: chat多模态(messages, field=${cachedStrategy.fieldName})`,
                    mode: 'chat',
                    format: 'chat',
                    fieldName: cachedStrategy.fieldName,
                    extraParams: cachedStrategy.extraParams || {},
                  });
                } else {
                  // 只尝试缓存的那一种策略
                  attempts.push({
                    label: `缓存策略: ${cachedStrategy.endpointType}/${cachedStrategy.format} field=${cachedStrategy.fieldName}`,
                    mode: cachedStrategy.endpointType + '-' + cachedStrategy.format,
                    format: cachedStrategy.format === 'json' || cachedStrategy.format === 'chat'
                      ? cachedStrategy.format
                      : 'formdata',
                    fieldName: cachedStrategy.fieldName,
                    extraParams: cachedStrategy.extraParams || {},
                  });
                }
              } else if (isChatEndpoint && imageEditBase64List.length > 0) {
                // ====== chat/completions 多模态方式（多张参考图按顺序作为image_url content块）======
                attempts.push({
                  label: 'chat多模态（参考图+提示词）',
                  mode: 'chat',
                  format: 'chat',
                  fieldName: 'image_url',
                  extraParams: {},
                });
              } else if (isGenEndpoint) {
                // ====== generations 端点：图生图首选（先无mode兼容，再有mode标准）======

                // 第1优先级：JSON + base64 + image 字段（无mode，第三方平台兼容性最好）
                if (imageEditBase64List.length > 0) {
                  attempts.push({
                    label: 'JSON base64 · field=image（无mode）',
                    mode: 'generations-json',
                    format: 'json',
                    fieldName: 'image',
                    extraParams: {},
                  });
                }

                // 第2优先级：JSON + base64 + image 字段（含mode，GPT-Image官方标准）
                if (imageEditBase64List.length > 0) {
                  attempts.push({
                    label: 'JSON base64 · field=image（含mode）',
                    mode: 'generations-json',
                    format: 'json',
                    fieldName: 'image',
                    extraParams: { mode: 'image-to-image', image_weight: strength },
                  });
                }

                // 第3优先级：FormData + image 字段（无mode）
                attempts.push({
                  label: 'FormData · field=image（无mode）',
                  mode: 'generations-form',
                  format: 'formdata',
                  fieldName: 'image',
                  extraParams: {},
                });

                // 第4优先级：FormData + image 字段（含mode）
                attempts.push({
                  label: 'FormData · field=image（含mode）',
                  mode: 'generations-form',
                  format: 'formdata',
                  fieldName: 'image',
                  extraParams: { mode: 'image-to-image', image_weight: strength },
                });

                // 第5优先级：FormData + images 字段（部分API用复数）
                attempts.push({
                  label: 'FormData · field=images',
                  mode: 'generations-form',
                  format: 'formdata',
                  fieldName: 'images',
                  extraParams: {},
                });
              } else if (isEditEndpoint) {
                // ====== edits 端点：图像编辑 ======
                // 双槽功能（换脸/款式上身）：只保留 field=image 一种方案，失败直接报错，不盲目探测扣费
                if (isDualSlotTryon) {
                  attempts.push({
                    label: 'edits · field=image',
                    mode: 'edits',
                    format: 'formdata',
                    fieldName: 'image',
                    extraParams: {},
                  });
                } else {
                  // 普通图生图：只保留 field=image 一种方案，避免多变体探测扣费
                  // 服装改色且启用了用户蒙版：携带真实蒙版做区域重绘
                  const hasUserMask = (task.featureId === 'design-recolor' || _isGpt26Task) && task.maskEnabled && task.maskDataUrl;
                  attempts.push({
                    label: hasUserMask ? 'edits 基础 · field=image（带用户蒙版）' : 'edits 基础 · field=image',
                    mode: 'edits',
                    format: 'formdata',
                    fieldName: 'image',
                    extraParams: hasUserMask ? { __useMask: 'true' } : {},
                  });
                }
              } else if (isVarEndpoint) {
                // ====== variations 端点（最不优先）======
                attempts.push({
                  label: 'variations · field=image（无prompt）',
                  mode: 'variations',
                  format: 'formdata',
                  fieldName: 'image',
                  extraParams: {},
                });
                attempts.push({
                  label: 'variations · field=images（无prompt）',
                  mode: 'variations',
                  format: 'formdata',
                  fieldName: 'images',
                  extraParams: {},
                });
              }

              // eslint-disable-next-line no-console
              logger.info(`${debugPrefix}   🖼️ 图生图策略：共 ${attempts.length} 种尝试方案 ` +
                `(endpoint=${endpoint.split('/').pop()}, cache=${useCacheStrategy ? 'ON' : 'off'})`);

              let fieldLastError = '';

              // 生成全透明 mask（用于 edits 端点）
              let maskFile: File | null = null;
              const getMaskFile = async (): Promise<File> => {
                if (maskFile) return maskFile;
                const canvas = document.createElement('canvas');
                canvas.width = 1;
                canvas.height = 1;
                maskFile = await new Promise<File>((resolve) => {
                  canvas.toBlob(
                    (blob) => resolve(new File([blob!], 'mask.png', { type: 'image/png' })),
                    'image/png',
                  );
                });
                return maskFile;
              };

              for (let ai = 0; ai < attempts.length; ai++) {
                const attempt = attempts[ai];
                // eslint-disable-next-line no-console
                logger.info(`${debugPrefix}   🖼️ 尝试 [${ai + 1}/${attempts.length}]: ${attempt.label}`);

                try {
                  let fieldRes: Response;
                  let fieldResponseText: string;

                  if (attempt.format === 'chat') {
                    // ===== chat/completions 多模态方式 =====
                    const refCount = imageEditBase64List.length;
                    let promptText = String(variant.body.prompt || '');
                    // 双槽：用 slot 感知指令；否则维持原有泛化编号
                    const dualInstr = buildDualSlotInstruction();
                    // 款式上身（shoot-tryon）双槽按模型取独立提示词：gpt 用 gptPrompt、gemini 用 geminiPrompt，
                    // 彻底分离不混用（gemini 需结构化强指令防重绘，gpt 简洁即可）
                    if (isDualSlotTryon && task.featureId === 'shoot-tryon') {
                      const tt = getFeatureTemplate(task.featureId)?.tryonTypes?.find(x => x.id === (task.tryonType || 'clothes'));
                      if (tt) {
                        if (dualIsGoogle && tt.geminiPrompt) promptText = tt.geminiPrompt;
                        else if (tt.gptPrompt) promptText = tt.gptPrompt;
                        else promptText = tt.prompt || promptText;
                      }
                    } else if (dualInstr) {
                      // 双槽 gemini/nano-banana（换背景/换脸/面料）：使用其专属指令作为唯一提示词，
                      // 不再叠加通用 prompt，避免与 gpt 的提示词混杂、减少模型误解（gpt 用 input_fidelity 锁身份，gemini 需独立指令）
                      if (isDualSlotTryon && dualIsGoogle) {
                        promptText = dualInstr;
                      } else {
                        promptText = dualInstr + promptText;
                      }
                    } else if (refCount > 1) {
                      const refLabels = Array.from({ length: refCount }, (_, i) => `参考图${i + 1}`).join('、');
                      promptText = `[共 ${refCount} 张参考图：${refLabels}，按顺序排列]\n${promptText}`;
                    }
                    // Gemini/nano-banana 走 chat 多模态，没有 gpt 的 input_fidelity 锁身份机制，
                    // 换装时容易重绘模特面部/表情。款式上身+gemini 时追加"像素级身份锁定"后缀，
                    // 把表情/神态/头部角度/姿态全部锁死，避免变成另一张脸（gpt 走 edits 端点不经过此分支）
                    if (task.featureId === 'shoot-tryon' && dualIsGoogle) {
                      promptText += '\n\n【最重要·像素级身份锁定】这是对图2这张照片的局部修改，只替换服装，不是重新生成照片。图2中人物的一切必须与图2原图完全一致、一个像素都不能改变：表情、眼神、神态、嘴角、眉毛、头型、头部角度与朝向、脸型、五官、发型、身材、姿势、手部动作、肤色，以及背景、场景、光线、色调、构图。禁止改变表情和神态、禁止换脸、禁止重绘整张照片、禁止调整整体色调。最终必须是与图2同一张脸、同一个表情、同一个头部角度、同一种姿势的同一张照片。';
                    }
                    const colorSuffix = buildColorPreserveSuffix();
                    if (colorSuffix) promptText = promptText + colorSuffix;
                    const chatContent: Array<Record<string, unknown>> = [];
                    if (isDualSlotTryon && imageEditBase64List.length >= 2) {
                      // Google/Gemini 官方最佳实践：每张图前插文字标签，再发图，最后放指令。
                      if (isFaceSwap) {
                        chatContent.push({ type: 'text', text: '图1（原模特底图）：' });
                        chatContent.push({ type: 'image_url', image_url: { url: imageEditBase64List[0] } });
                        chatContent.push({ type: 'text', text: '图2（目标人脸照片）：' });
                        chatContent.push({ type: 'image_url', image_url: { url: imageEditBase64List[1] } });
                        for (let ei = 2; ei < imageEditBase64List.length; ei++) {
                          chatContent.push({ type: 'text', text: `图${ei + 1}：` });
                          chatContent.push({ type: 'image_url', image_url: { url: imageEditBase64List[ei] } });
                        }
                        chatContent.push({ type: 'text', text: '指令：以图1为底图，保持图1的身材、姿势、发型、服装、背景完全不变，只把图1的面部替换成图2的脸，五官特征照搬图2。' + promptText });
                      } else if (isBgSwap) {
                        chatContent.push({ type: 'text', text: '图1（原图/含人物商品）：' });
                        chatContent.push({ type: 'image_url', image_url: { url: imageEditBase64List[0] } });
                        chatContent.push({ type: 'text', text: '图2（目标背景图）：' });
                        chatContent.push({ type: 'image_url', image_url: { url: imageEditBase64List[1] } });
                        for (let ei = 2; ei < imageEditBase64List.length; ei++) {
                          chatContent.push({ type: 'text', text: `图${ei + 1}：` });
                          chatContent.push({ type: 'image_url', image_url: { url: imageEditBase64List[ei] } });
                        }
                        chatContent.push({ type: 'text', text: '指令：保持图1主体每个像素完全不变，只把图1的背景替换成图2的背景场景，主体颜色和光影与图1一致。' + promptText });
                      } else {
                        const chatTypeMap: Record<string, string> = {
                          clothes: '衣服款式图', pants: '裤子款式图', inner: '内搭款式图',
                          skirt: '裙子款式图', accessory: '配饰图（包/帽/围巾/首饰）', shoes: '鞋子款式图',
                        };
                        const chatItemMap: Record<string, string> = {
                          clothes: '衣服', pants: '裤子', inner: '内搭', skirt: '裙子',
                          accessory: '配饰佩戴到', shoes: '鞋子',
                        };
                        const chatLabel = chatTypeMap[task.tryonType || 'clothes'] || '衣服款式图';
                        const chatItem = chatItemMap[task.tryonType || 'clothes'] || '衣服';
                        chatContent.push({ type: 'text', text: `图1（${chatLabel}）：` });
                        chatContent.push({ type: 'image_url', image_url: { url: imageEditBase64List[0] } });
                        chatContent.push({ type: 'text', text: '图2（模特照片底图）：' });
                        chatContent.push({ type: 'image_url', image_url: { url: imageEditBase64List[1] } });
                        for (let ei = 2; ei < imageEditBase64List.length; ei++) {
                          chatContent.push({ type: 'text', text: `图${ei + 1}：` });
                          chatContent.push({ type: 'image_url', image_url: { url: imageEditBase64List[ei] } });
                        }
                        // 款式上身双槽：图片标签 + 模型专属提示词（gemini/gpt 独立，不叠加通用指令）
                        if (task.featureId === 'shoot-tryon') {
                          chatContent.push({ type: 'text', text: promptText });
                        } else {
                          chatContent.push({ type: 'text', text: `指令：将图1的${chatItem}${chatItem === '配饰佩戴到' ? '' : '穿'}到图2模特身上，保持图2模特的脸、姿势、背景不变，只换${chatItem}。` + promptText });
                        }
                      }
                    } else {
                      chatContent.push({ type: 'text', text: promptText });
                      imageEditBase64List.forEach((b64) => {
                        chatContent.push({ type: 'image_url', image_url: { url: b64 } });
                      });
                    }
                    const chatBody: Record<string, unknown> = {
                      model: variant.body.model,
                      n: variant.body.n || 1,
                      messages: [
                        {
                          role: 'user',
                          content: chatContent,
                        },
                      ],
                    };
                    // nano-banana/gemini 图生图（OpenAI 兼容 chat/completions 多模态）：
                    // 图生图 chat/completions 端点：中转(ai.t8star)只认 size 像素字段（如 "1792x2400"），
                    // 不认 image_size/generationConfig/extra_body（image_size 仅文生图/ images 接口用）。
                    // 2026-10-12 15:52 实测确认：图生图 chat 只发 size 像素即可出正确分辨率(2K/4K)。
                    // 直接从 task.ratio 解析像素强制设置，不依赖 variant.body.size（避免该字段在 chat 分支读取为 undefined）。
                    const pm = task.ratio.match(/(\d+)\s*[x×X]\s*(\d+)/);
                    if (pm) {
                      chatBody.size = `${pm[1]}x${pm[2]}`;
                    } else if (variant.body.size) {
                      chatBody.size = variant.body.size;
                    }
                    // 诊断：确认尺寸参数是否真正进入 chat body（不被 300 字符截断隐藏）
                    // eslint-disable-next-line no-console
                    logger.info(`${debugPrefix}   chat body 尺寸参数: model=${String(chatBody.model)} image_size=${JSON.stringify(chatBody.image_size)} aspect_ratio=${JSON.stringify(chatBody.aspect_ratio)} size=${JSON.stringify(chatBody.size)} generationConfig=${JSON.stringify(chatBody.generationConfig)} extra_body=${JSON.stringify(chatBody.extra_body)} contentBlocks=${Array.isArray((chatBody.messages as any)?.[0]?.content) ? (chatBody.messages as any)[0].content.length : 0}`);
                    requestHeaders['Content-Type'] = 'application/json';
                    // eslint-disable-next-line no-console
                    logger.info(`${debugPrefix}   chat/completions body:`, String(JSON.stringify(chatBody).slice(0, 300) + '...'));

                    fieldRes = await fetchWithTimeout(endpoint, {
                      method: 'POST',
                      mode: 'cors',
                      headers: requestHeaders,
                      body: JSON.stringify(chatBody),
                    });
                    fieldResponseText = await fieldRes.text();
                  } else if (attempt.format === 'formdata') {
                    const fd = new FormData();

                    // 方式A（标准多文件）：同一字段名多次 append
                    // 多数后端框架会自动解析为数组（如 Express multer、Fastify files）
                    // 改色+用户蒙版：edits 必须 image 与 mask 严格 1:1 对齐才能让蒙版区域锁定生效。
                    // 双槽改色(原图base+色图color)若两张都 append 到 image，单张 mask 无法正确对应原图，
                    // 会导致蒙版失效或把色图当主图。因此带蒙版时只发 base 原图（色图信息由提示词【选色】携带）。
                    const maskExclusiveFiles = (attempt.extraParams.__useMask === 'true' && task.featureId === 'design-recolor' && task.maskEnabled)
                      ? imageEditFiles.slice(0, 1)
                      : imageEditFiles;
                    logger.info(`${debugPrefix}   📦 FormData 参考图数量=${imageEditFiles.length}, 字段名=${attempt.fieldName}` +
                      `${maskExclusiveFiles.length < imageEditFiles.length ? '（改色+蒙版：仅发原图 base 与 mask 对齐）' : ''}`);
                    maskExclusiveFiles.forEach((file, idx) => {
                      fd.append(attempt.fieldName, file, file.name);
                      logger.info(`${debugPrefix}     [${idx + 1}] append ${attempt.fieldName}: ${file.name} (${(file.size / 1024).toFixed(1)}KB)`);
                    });

                    // 多图时不追加 images[0]/image_0 等冗余字段，避免后端解析错误
                    // 只靠同一字段名多次append，多数后端框架会自动解析为数组

                    // 打印 FormData 条目（调试用）
                    const fdEntries = Array.from(fd.entries());
                    logger.info(`${debugPrefix}   📋 FormData 条目数=${fdEntries.length}`);
                    fdEntries.forEach((entry, i) => {
                      const [k, v] = entry;
                      const vInfo = v instanceof File ? `File: ${v.name} (${(v.size / 1024).toFixed(1)}KB)` : String(v).slice(0, 50);
                      logger.info(`${debugPrefix}     [${i}] ${k} = ${vInfo}`);
                    });

                    // edits 端点加 mask：有用户蒙版则用真实蒙版（白=重绘），否则全透明（编辑整张图）
                    if (attempt.extraParams.__useMask === 'true') {
                      if (task.maskEnabled && task.maskDataUrl && (task.featureId === 'design-recolor' || _isGpt26Task)) {
                        // 用户涂抹的真实蒙版：base64 dataURL -> File
                        try {
                          // inpaint 模型要求 mask 与 image 严格同尺寸，需把用户蒙版缩放到压缩后 image 的尺寸
                          // gpt-image-2.6：官方语义是"透明区=要重绘"，需把本地"白=重绘"翻成透明
                          let maskFile = _isGpt26Task
                            ? await maskDataUrlToOpenAIFile(task.maskDataUrl)
                            : await maskDataUrlToFile(task.maskDataUrl);
                          if ((isInpaintModel || _isGpt26Task) && imageEditFiles.length > 0) {
                            try {
                              const target = await getImageNaturalSize(imageEditFiles[0]);
                              maskFile = await resizeMaskFile(maskFile, target.width, target.height);
                            } catch (e) {
                              logger.warn(`${debugPrefix}   ⚠️ 蒙版缩放失败，使用原始蒙版:`, String(e));
                            }
                          }
                          fd.append('mask', maskFile, maskFile.name);
                        } catch (e) {
                          logger.warn(`${debugPrefix}   ⚠️ 用户蒙版解析失败，回退全透明mask:`, String(e));
                          const mask = await getMaskFile();
                          fd.append('mask', mask, mask.name);
                        }
                      } else {
                        const mask = await getMaskFile();
                        fd.append('mask', mask, mask.name);
                      }
                    }

                    // 图生图关键参数：mode + image_weight（只有attempt明确要求时才添加）
                    if (isGenEndpoint && attempt.extraParams.mode) {
                      fd.append('mode', attempt.extraParams.mode);
                      fd.append('image_weight', attempt.extraParams.image_weight || strength);
                    } else if (isEditEndpoint && !modelLower.includes('gpt-image') && !isInpaintModel) {
                      fd.append('strength', strength);
                    }
                    // input_fidelity 非 OpenAI 标准参数，部分中转（fuyao47 等）会回 400「Unsupported ADX parameters: input_fidelity」。
                    // gpt-image edits 依赖多张 image 参考图锁定身份，故不再发送该字段。
                    // 【隔离边界】以下逻辑仅属于 gpt-image 系（dualIsOpenAIImage），不改 gemini/volc 分支。

                    // variations 端点不需要 prompt
                    if (!isVarEndpoint && attempt.extraParams.__useMask !== 'true' ? true : !isVarEndpoint) {
                      let promptText = String(variant.body.prompt || '');
                      // 款式上身（shoot-tryon）双槽按模型取独立提示词（gpt-image 走 edits formdata 也生效）
                      if (isDualSlotTryon && task.featureId === 'shoot-tryon') {
                        const tt = getFeatureTemplate(task.featureId)?.tryonTypes?.find(x => x.id === (task.tryonType || 'clothes'));
                        if (tt) {
                          if (dualIsOpenAIImage && tt.gptPrompt) promptText = tt.gptPrompt;
                          else if (dualIsGoogle && tt.geminiPrompt) promptText = tt.geminiPrompt;
                          else promptText = tt.prompt || promptText;
                        }
                      } else {
                        // 双槽：用 slot 感知指令；否则维持原有泛化编号
                        const dualInstr = buildDualSlotInstruction();
                        if (dualInstr) {
                          promptText = dualInstr + promptText;
                        } else if (imageEditFiles.length > 1) {
                          const refLabels = Array.from({ length: imageEditFiles.length }, (_, i) => `参考图${i + 1}`).join('、');
                          promptText = `[共 ${imageEditFiles.length} 张参考图：${refLabels}，按顺序排列]\n${promptText}`;
                        }
                      }
                      const colorSuffix = buildColorPreserveSuffix();
                      if (colorSuffix) promptText = promptText + colorSuffix;
                      fd.append('prompt', promptText);
                    }
                    fd.append('model', String(variant.body.model || ''));
                    if (variant.body.n !== undefined) {
                      // edits 端点：多数中转/官方对 n>1 直接 400（"n currently supports 1 only"）。
                      // 逐张 n=1 最稳，剩余张数由「数量不足补齐」循环并发补足——张数不减，只换调用形状。
                      const nRequested = Number(variant.body.n);
                      if (isEditEndpoint && nRequested > 1) {
                        logger.info(`${debugPrefix}   🔁 edits 端点不发 n>1：本次 n=1（请求 ${nRequested} 张，剩余由补齐并发完成）`);
                        fd.append('n', '1');
                      } else {
                        fd.append('n', String(variant.body.n));
                      }
                    }
                    if (variant.body.size) fd.append('size', String(variant.body.size));
                    if (variant.body.quality) fd.append('quality', String(variant.body.quality));
                    if (variant.body.negative_prompt) fd.append('negative_prompt', String(variant.body.negative_prompt));
                    // background：图生图（edits / generations-form）此前没发，导致 2.5/2.6 的“透明背景”在图生图下失效
                    if (variant.body.background) fd.append('background', String(variant.body.background));

                    // ===== gpt-image-2.6 专属参数透传（仅 body 中实际存在时 append；2 / 2.5 不赋值故不受影响） =====
                    if (variant.body.complexity) fd.append('complexity', String(variant.body.complexity));
                    if (variant.body.output_format) fd.append('output_format', String(variant.body.output_format));
                    if (variant.body.output_compression !== undefined) fd.append('output_compression', String(variant.body.output_compression));
                    if (variant.body.frame_count !== undefined) fd.append('frame_count', String(variant.body.frame_count));
                    if (variant.body.frame_duration_ms !== undefined) fd.append('frame_duration_ms', String(variant.body.frame_duration_ms));

                    // ===== gpt-image-2.6 markup 标注层（透明 PNG，圈出要修改的区域；仅 2.6） =====
                    // 与 mask 二选一：mask 是逐像素掩码，更精确，两者同时传可能冲突
                    if (isGpt26Model && task.markupDataUrl && !(task.maskEnabled && task.maskDataUrl)) {
                      try {
                        const mkFile = await maskDataUrlToFile(task.markupDataUrl);
                        fd.append('markup', mkFile, 'markup.png');
                      } catch (e) {
                        logger.warn(`${debugPrefix} markup 注入失败，已跳过：${String(e)}`);
                      }
                    }

                    // 额外参数（跳过内部标记 __useMask）
                    for (const [k, v] of Object.entries(attempt.extraParams)) {
                      if (k.startsWith('__')) continue;
                      fd.append(k, v);
                    }

                    // 日志
                    const entriesLog: Record<string, string> = {};
                    for (const [k, v] of fd.entries()) {
                      if (v instanceof File) {
                        entriesLog[k] = `[File: ${v.name}, ${(v.size / 1024).toFixed(1)}KB, ${v.type}]`;
                      } else {
                        entriesLog[k] = String(v);
                      }
                    }
                    // eslint-disable-next-line no-console
                    logger.info(`${debugPrefix}   FormData:`, JSON.stringify(entriesLog, null, 2));

                    fieldRes = await fetchWithTimeout(endpoint, {
                      method: 'POST',
                      mode: 'cors',
                      headers: requestHeaders,
                      body: fd,
                    });
                    fieldResponseText = await fieldRes.text();
                  } else {
                    // JSON + base64 方式（多图用 images 数组，单图用原字段名保持兼容）
                    const jsonBody: Record<string, unknown> = {
                      ...variant.body,
                    };
                    // 双槽：用 slot 感知结构化指令兜底；否则维持原有泛化编号
                    const dualInstr = buildDualSlotInstruction();
                    if (dualInstr && jsonBody.prompt) {
                      jsonBody.prompt = dualInstr + String(jsonBody.prompt);
                    } else if (imageEditBase64List.length > 1 && jsonBody.prompt) {
                      const refLabels = Array.from({ length: imageEditBase64List.length }, (_, i) => `参考图${i + 1}`).join('、');
                      jsonBody.prompt = `[共 ${imageEditBase64List.length} 张参考图：${refLabels}，按顺序排列]\n${String(jsonBody.prompt)}`;
                    }
                    // 双槽 gemini/nano-banana：generations 端点多图 images 数组被中转忽略、只认单图字段（丢图2），
                    // 故前端把「款式图(上)+模特图(下)」合成一张单图上传，保证两张图都到达且单图可出 2K/4K。
                    // 【隔离边界】以下逻辑仅属于 gemini/nano-banana 系（dualIsGoogle）：
                    //   gpt-image 不经过此分支（它们走 edits formdata 分支，见 L1770 附近）；
                    //   修改 gemini 行为只在此分支内进行，禁止改动 gpt/volc 分支。
                    let composedDual = false;
                    if (isDualSlotTryon && dualIsGoogle && imageEditBase64List.length >= 2) {
                      const composed = await composeTwoImagesToSingle(imageEditBase64List, 768, debugPrefix);
                      if (composed) {
                        composedDual = true;
                        jsonBody[attempt.fieldName] = composed;
                        // 拼图单图一次只能出 1 张：强制 n=1，避免请求 n=2 被上游按 n 扣费却只返回 1 张（扣费与结果不一致）。
                        // 若用户要多张，后续由"数量不足补齐"循环自动再发（见 L2277 补齐逻辑），不会漏张也不重复扣费。
                        if (jsonBody.n !== undefined) {
                          // eslint-disable-next-line no-console
                          logger.info(`${debugPrefix}   🧩 双槽 gemini 拼图单图强制 n: ${jsonBody.n} → 1（一次拼图只出 1 张，避免按 n 扣费）`);
                          jsonBody.n = 1;
                        }
                        const basePrompt = String(jsonBody.prompt || '');
                        // gemini/nano-banana 双槽款式上身：默认强加防泛红/中性白平衡约束（该系模型高频整体偏红），
                        // 不依赖用户开启色彩保真/自动校色开关，避免整图泛红。
                        const antiRed =
                          `整幅输出必须保持中性真实白平衡，禁止整体偏红、泛红、红色色温漂移、面部潮红、皮肤发红，` +
                          `禁止暖红滤镜、禁止红色通道溢出，下半部分模特肤色和背景颜色必须与拼图下半部分原图完全一致，不得偏暖红。`;
                        const colorSuffix = buildColorPreserveSuffix();
                        jsonBody.prompt =
                          `输入图片由上下两半组成：上半部分是衣服款式图，下半部分是模特照片底图。` +
                          `请把上半部分展示的衣服穿到下半部分模特的身上。` +
                          `严格保持下半部分模特每一个像素不变：面部五官、表情、发型、身材、姿势、肤色、皮肤颜色、手上动作、鞋、背景、场景、光线、色调，全部不得重绘、不得偏色、禁止泛红。` +
                          `只改变下半部分模特身上的这一件衣服（款式、颜色、图案、材质来自上半部分）。` +
                          `最终只输出下半部分这位模特被换上该衣服后的完整照片，裁掉上半部分。` +
                          `这是换装不是重绘，禁止换脸、禁止改身材、禁止调整体色调。` +
                          antiRed +
                          (colorSuffix ? colorSuffix : '') +
                          (basePrompt ? `\n用户补充要求：${basePrompt}` : '');
                        // eslint-disable-next-line no-console
                        logger.info(`${debugPrefix}   🧩 双槽 gemini 已合成单图上传（上款式/下模特），prompt 已改写为拼图指令`);
                      }
                    }
                    if (imageEditBase64List.length === 1) {
                      jsonBody[attempt.fieldName] = imageEditBase64List[0];
                    } else if (isDualSlotTryon && dualIsVolc) {
                      // 火山 Seedream：顶层 image 字段直接传数组（图1衣服, 图2模特底图），官方多图参考格式
                      jsonBody.image = imageEditBase64List.slice(0, 14);
                    } else if (!composedDual) {
                      // 多图：images 数组字段；同时保留第一张用原字段名（部分API只认单图字段）
                      jsonBody.images = imageEditBase64List;
                      jsonBody[attempt.fieldName] = imageEditBase64List[0];
                    }
                    // edits 端点：与 FormData 分支一致，不发 n>1（上游常回 400 "n currently supports 1 only"），
                    // 剩余张数由「数量不足补齐」循环并发补足
                    if (isEditEndpoint && Number(jsonBody.n) > 1) {
                      logger.info(`${debugPrefix}   🔁 edits 端点不发 n>1：本次 n=1（请求 ${String(jsonBody.n)} 张，剩余由补齐并发完成）`);
                      jsonBody.n = 1;
                    }
                    // 图生图关键参数：mode + image_weight（只有attempt明确要求时才添加，避免第三方平台不支持导致失败）
                    if (isGenEndpoint && attempt.extraParams.mode) {
                      jsonBody.mode = attempt.extraParams.mode;
                      jsonBody.image_weight = attempt.extraParams.image_weight || strength;
                    } else if (isEditEndpoint && !modelLower.includes('gpt-image')) {
                      jsonBody.strength = strength;
                    }
                    requestHeaders['Content-Type'] = 'application/json';
                    // eslint-disable-next-line no-console
                    logger.info(`${debugPrefix}   JSON body keys: ${Object.keys(jsonBody).join(', ')}`, `(images count=${imageEditBase64List.length}, total base64 chars=${imageEditBase64List.reduce((s, b) => s + b.length, 0)})`);

                    fieldRes = await fetchWithTimeout(endpoint, {
                      method: 'POST',
                      mode: 'cors',
                      headers: requestHeaders,
                      body: JSON.stringify(jsonBody),
                    });
                    fieldResponseText = await fieldRes.text();
                  }

                  // eslint-disable-next-line no-console
                  logger.info(`${debugPrefix}   响应: HTTP ${fieldRes.status} ${fieldRes.statusText}`);

                  if (fieldRes.ok) {
                    // 成功：检查 revised_prompt 验证参考图是否生效
                    let revisedPrompt = '';
                    try {
                      const parsed = JSON.parse(fieldResponseText);
                      revisedPrompt =
                        parsed?.data?.[0]?.revised_prompt ||
                        parsed?.revised_prompt ||
                        '';
                    } catch { /* ignore */ }

                    if (revisedPrompt) {
                      // eslint-disable-next-line no-console
                      logger.info(`${debugPrefix}   📝 revised_prompt:`, String(revisedPrompt));
                      // revised_prompt 与原提示词接近 → 参考图可能未生效（但仍算成功，不做失败判定）
                      const originalPrompt = String(variant.body.prompt || '').trim();
                      if (originalPrompt && revisedPrompt.length < originalPrompt.length * 1.2) {
                        // eslint-disable-next-line no-console
                        logger.warn(`${debugPrefix}   ⚠️ 可能参考图未生效：revised_prompt 与原提示词长度接近`);
                      }
                    } else {
                      // eslint-disable-next-line no-console
                      logger.info(`${debugPrefix}   ℹ️ 响应中无 revised_prompt 字段`);
                    }

                    fieldResult = { res: fieldRes, responseText: fieldResponseText };
                    succeededFieldName = attempt.fieldName;
                    succeededMode = attempt.mode;
                    succeededExtraParams = { ...attempt.extraParams };
                    delete succeededExtraParams.__useMask;
                    break;
                  }

                  const errInfo = parseErrorDetail(fieldResponseText);
                  const lower = fieldResponseText.toLowerCase();
                  const isFieldError =
                    lower.includes('missing required parameter') ||
                    lower.includes('required parameter') ||
                    lower.includes('image is required') ||
                    lower.includes('invalid_request') ||
                    lower.includes('unsupported') ||
                    lower.includes('not support') ||
                    fieldRes.status === 400 ||
                    fieldRes.status === 422;

                  // eslint-disable-next-line no-console
                  logger.warn(`${debugPrefix}   ⚠️ 失败: HTTP ${fieldRes.status} - ${errInfo.message || fieldResponseText.slice(0, 120)}`);

                  fieldLastError = `方案"${attempt.label}"失败: HTTP ${fieldRes.status} - ${errInfo.message || fieldResponseText.slice(0, 200)}`;

                  if (!isFieldError && fieldRes.status !== 404) {
                    lastError = `HTTP ${fieldRes.status}: ${errInfo.message || fieldResponseText.slice(0, 200)}`;
                    lastFullError = fieldResponseText;
                    break;
                  }
                  lastError = fieldLastError;
                  lastFullError = fieldResponseText;
                } catch (fetchErr) {
                  // eslint-disable-next-line no-console
                  logger.warn(`${debugPrefix}   ⚠️ 请求异常:`, String(fetchErr));
                  const fetchMsg = String(fetchErr instanceof Error ? fetchErr.message : fetchErr);
                  const isAbort = fetchErr instanceof Error && fetchErr.name === 'AbortError';
                  // 网络级失败（连接被关闭/CORS/跨域/Failed to fetch/ERR_CONNECTION_CLOSED等）：
                  // 请求可能已到达服务器并计费，继续尝试下一个方案只会重复扣费且同样被拦截，立即中止
                  const isNetworkError =
                    fetchErr instanceof TypeError ||
                    /failed to fetch|networkerror|load failed|cors|network|err_connection/i.test(fetchMsg);
                  lastError = fetchMsg;
                  // 超时 / 网络错误：直接终止，不再尝试下一种策略，避免重复计费
                  if (isAbort || isNetworkError) {
                    throw fetchErr;
                  }
                  if (ai === attempts.length - 1) {
                    throw fetchErr;
                  }
                }
              }

              if (!fieldResult) {
                // 所有方案都失败
                // eslint-disable-next-line no-console
                logger.info(`${debugPrefix}   🔄 所有图生图方案失败，尝试下一个变体/端点...`);

                // 缓存策略失败计数
                if (useCacheStrategy && cachedStrategy) {
                  const failCount = (apiConfig.cachedImageEditStrategyFailures || 0) + 1;
                  if (failCount >= 3) {
                    updateApiConfig(apiConfig.id, {
                      cachedImageEditStrategy: undefined,
                      cachedImageEditStrategyFailures: 0,
                    });
                    // eslint-disable-next-line no-console
                    logger.info(`${debugPrefix}   🗑️ 缓存策略已失败${failCount}次，已清除`);
                  } else {
                    updateApiConfig(apiConfig.id, { cachedImageEditStrategyFailures: failCount });
                    // eslint-disable-next-line no-console
                    logger.info(`${debugPrefix}   ⚠️ 缓存策略失败，累计: ${failCount}/3`);
                  }
                }

                // 图生图 n>1 不被上游接受（如 edits 直接回 400 "n currently supports 1 only"）：
                // 不当作致命错误 → 记录该渠道能力，改为 n=1 逐张（并发）生成，剩余张数由补齐循环完成，
                // 避免"请求 2/3/4 张全部失败"。下次直接用 n=1 主请求，不再浪费一次失败请求。
                const nRejectText = String(lastError || '');
                if (
                  isImageEditMode &&
                  Number(body.n || 1) > 1 &&
                  /n\s*(currently\s*)?supports?\s*(only\s*)?1|only\s*supports?\s*(n\s*=?\s*)?1|n\s*must\s*be\s*1|batch\s*size/i.test(nRejectText)
                ) {
                  logger.info(`${debugPrefix}   🎯 上游不接受 n>1（${nRejectText.slice(0, 140)}），改为 n=1 逐张生成`);
                  updateApiConfig(apiConfig.id, { singleImageOnly: true });
                  triedEndpoints = endpoints.length + 1;
                  break;
                }

                // 内容安全策略拒绝（HTTP 451 / content safety / safety policy）等"重试必再被拒"的错误：
                // 内容未变，降级变体/换端点照样被拒，且每次请求都会计费 → 立即终止所有变体与端点，避免重复扣费
                if (
                  lastError &&
                  (lastError.includes('451') ||
                    /content safety|safety policy|rejected by the content/i.test(lastError))
                ) {
                  triedEndpoints = endpoints.length + 1;
                  throw new Error(lastError);
                }

                if (vi < bodyVariants.length - 1) continue;
                if (triedEndpoints < endpoints.length) break;
                throw new Error(lastError || '图生图请求失败');
              }

              // 成功
              // eslint-disable-next-line no-console
              logger.info(`${debugPrefix}   ✅ 图生图成功: mode=${succeededMode}, field="${succeededFieldName}"`);
              // 记录实际成功的配置到函数作用域，供补齐逻辑使用
              successFieldName = succeededFieldName;
              successMode = succeededMode;
              successExtraParams = { ...succeededExtraParams };

              // 缓存完整成功策略（endpoint类型 + 格式 + 字段名 + extraParams）
              if (!apiConfig.cachedImageEditStrategy && succeededMode) {
                let endpointType: 'generations' | 'edits' | 'variations' | 'chat' = 'generations';
                if (isChatEndpoint) endpointType = 'chat';
                else if (isGenEndpoint) endpointType = 'generations';
                else if (isEditEndpoint) endpointType = 'edits';
                else if (isVarEndpoint) endpointType = 'variations';

                const strategy = {
                  endpointType,
                  format:
                    succeededMode.includes('json') || succeededMode === 'chat'
                      ? ('json' as const)
                      : ('formdata' as const),
                  fieldName: succeededFieldName,
                  extraParams:
                    Object.keys(succeededExtraParams).length > 0
                      ? succeededExtraParams
                      : undefined,
                };
                updateApiConfig(apiConfig.id, {
                  cachedImageEditStrategy: strategy,
                  cachedImageEditStrategyFailures: 0,
                });
                // eslint-disable-next-line no-console
                logger.info(`${debugPrefix}   💾 已缓存图生图策略:`, JSON.stringify(strategy));
              }
              // 跳过后面的 fetch
            } else {
              // 文生图模式：JSON 请求体
              requestHeaders['Content-Type'] = 'application/json';
              requestBody = JSON.stringify(variant.body);
            }

            // 统一 res / responseText：图生图已在字段循环中获取，文生图这里发请求
            let res: Response;
            let responseText: string;
            if (useImageEditFlow && fieldResult) {
              res = fieldResult.res;
              responseText = fieldResult.responseText;
            } else {
              logger.info(`${debugPrefix}   📤 发送请求：文生图, endpoint=${endpoint}, body keys=${Object.keys(variant.body).join(',')}`);
              res = await fetchWithTimeout(endpoint, {
                method: 'POST',
                mode: 'cors',
                headers: requestHeaders,
                body: requestBody,
              });
              responseText = await res.text();
            }
            // eslint-disable-next-line no-console
            logger.info(`${debugPrefix}   响应状态:`, { arg0: res.status, arg1: res.statusText });
            logger.info(`${debugPrefix}   响应 headers:`, String(Object.fromEntries(res.headers.entries())));
            // eslint-disable-next-line no-console
            logger.info(`${debugPrefix}   响应完整文本:`, String(responseText));  // 完整打印不截断

            if (!res.ok) {
              const errInfo = parseErrorDetail(responseText);
              let errMsg = errInfo.message || errInfo.full.slice(0, 300);
              // 404 时附加更友好的提示 + 实际请求URL
              if (res.status === 404) {
                errMsg = `${errMsg || 'Invalid URL'}（请求地址: ${endpoint}）\nAPI路径不存在，请检查Base URL是否正确`;
              }
              lastError = `HTTP ${res.status}${errInfo.code ? ` [${errInfo.code}]` : ''}: ${errMsg}`;
              lastFullError = responseText;

              // eslint-disable-next-line no-console
              logger.warn(`${debugPrefix}   ❌ 请求失败:`, String(lastError));
              // eslint-disable-next-line no-console
              logger.warn(`${debugPrefix}   完整错误响应:`, String(responseText));

              // 429 限流：团队合计 >100 请求/分钟，继续重试只会被限更久，直接终止
              if (res.status === 429) {
                lastError = `触发限流（HTTP 429）：该 API Key 团队合计超过 100 请求/分钟。请降低并发或稍后重试，多开 Key 不会提高额度。`;
                lastFullError = responseText;
                triedEndpoints = endpoints.length + 1;
                break;
              }

              // GIF 帧 sheet 放不下：size 与 frame_count 的组合超出上游 sheet 画布上限（1K 能出、2K 放不下就是它），
              // 相同参数重试必然继续失败且照常计费 → 直接终止
              if (isGpt26Model && String(body.output_format || '') === 'gif' && /No supported sheet fits/i.test(responseText)) {
                lastError = `GIF 帧画布放不下：当前 ${sizeStr} + ${String(body.frame_count)} 帧超出上游 sheet 上限。请把尺寸降到 1K（如 1024×1024）或把帧数减到 2~4；需要精确大尺寸请改用 PNG/JPEG/WebP。`;
                lastFullError = responseText;
                triedEndpoints = endpoints.length + 1;
                break;
              }

              // 内容安全拦截：解析 error.moderation_details，区分输入阶段（提示词/参考图）还是输出阶段
              const moderationStage = (() => {
                try {
                  const j = JSON.parse(responseText);
                  const md = j?.error?.moderation_details;
                  if (!md || typeof md !== 'object') return '';
                  const s = md.stage || md.moderation_stage;
                  if (typeof s === 'string') return s.toLowerCase();
                  if (md.input) return 'input';
                  if (md.output) return 'output';
                } catch { /* 非 JSON 时忽略 */ }
                return '';
              })();
              if (errInfo.code === 'moderation_blocked' || /moderation_blocked|rejected by the safety system/i.test(responseText)) {
                const stageText = moderationStage.includes('input')
                  ? '输入阶段（提示词或参考图）被拦'
                  : moderationStage.includes('output')
                    ? '输出阶段（生成结果）被拦'
                    : '输入或输出阶段被拦';
                lastError = `内容安全拦截（${stageText}）：${errMsg}\n换一张参考图或改写提示词后重试；原样重试会再次被拒并继续计费。`;
                lastFullError = responseText;
                triedEndpoints = endpoints.length + 1;
                break;
              }

              // 内容安全策略拒绝（HTTP 451 / content safety / safety policy）等"重试必再被拒"的错误：
              // 内容未变，降级变体/换端点照样被拒，且每次请求都会计费 → 立即终止所有变体与端点，避免重复扣费
              const errMsgLower = errMsg.toLowerCase();
              if (
                res.status === 451 ||
                errMsgLower.includes('content safety') ||
                errMsgLower.includes('safety policy') ||
                errMsgLower.includes('rejected by the content')
              ) {
                lastError = `HTTP ${res.status}${errInfo.code ? ` [${errInfo.code}]` : ''}: ${errMsg}`;
                lastFullError = responseText;
                triedEndpoints = endpoints.length + 1;  // 终止所有端点重试
                break;  // 跳出变体循环，不再降级
              }

              // 无可用渠道（HTTP 503 / "无可用渠道" / "no available distributor" / "no available channel"）：
              // 上游该模型渠道不可用，重试/降级变体/换端点必再失败，且请求已计费 → 立即终止，避免重复扣费
              if (
                res.status === 503 ||
                res.status === 502 ||
                res.status === 500 ||
                errMsgLower.includes('无可用渠道') ||
                errMsgLower.includes('no available distributor') ||
                errMsgLower.includes('no available channel') ||
                errMsgLower.includes('channel not available')
              ) {
                lastError = `HTTP ${res.status}: ${errMsg}`;
                lastFullError = responseText;
                lastFailureReason = 'channel';
                triedEndpoints = endpoints.length + 1;  // 终止所有端点重试
                break;  // 跳出变体循环，不再降级
              }

              // 如果是 invalid_request 类错误，且还有下一个变体，继续降级尝试
              if (isInvalidRequestError(res.status, errInfo) && vi < bodyVariants.length - 1) {
                // eslint-disable-next-line no-console
                logger.info(`${debugPrefix}   🔄 检测到 invalid_request，尝试下一个请求体变体...`);
                continue;
              }

              // 如果是 n>1 不支持的错误，跳出到 n=1 循环降级逻辑
              if (
                (task.imageCount || 1) > 1 &&
                (res.status === 400 ||
                  responseText.toLowerCase().includes('n must be') ||
                  responseText.toLowerCase().includes('only supports') ||
                  responseText.toLowerCase().includes('batch size'))
              ) {
                // eslint-disable-next-line no-console
                logger.info(`${debugPrefix} 检测到 n>1 不支持，跳出到 n=1 循环降级...`);
                // 标记让外层也跳出 endpoint 循环
                triedEndpoints = endpoints.length + 1;
                break;
              }

              // 404 / 401 / 405：跳过当前 endpoint，试下一个
              if (res.status === 404 || res.status === 401 || res.status === 405) {
                if (!lastFailureReason) lastFailureReason = 'endpoint';
                break;
              }

              // 其他错误且已经是最后一个变体：如果还有下一个 endpoint 继续，否则抛
              if (vi < bodyVariants.length - 1) {
                continue; // 再试试下一个变体
              }
              // endpoint 内所有变体都失败了，如果还有下一个 endpoint 就继续
              if (triedEndpoints < endpoints.length) {
                break; // 跳出变体循环，外层会继续下一个 endpoint
              }
              // 所有 endpoint 所有变体都失败了
              if (res.status === 400 && !lastFailureReason) lastFailureReason = 'param';
              throw new Error(lastError);
            }

            // ===== 请求成功，解析响应 =====
            let data: any = null;
            try {
              data = JSON.parse(responseText);
            } catch (parseErr) {
              lastError = `响应不是有效 JSON: ${responseText.slice(0, 200)}`;
              lastFullError = responseText;
              // eslint-disable-next-line no-console
              logger.error(`${debugPrefix}   ❌ JSON解析失败:`, String(parseErr));
              continue; // 试试下一个变体？不太可能成功但保险起见
            }

            // eslint-disable-next-line no-console
            logger.info(`${debugPrefix}   ✅ 响应数据:`, String(data));

            // ===== 使用统一解析函数提取图片 =====
             const parsedImages = parseImagesFromResponse(data, b64MimeForOutputFormat(variant.body?.output_format));
             // eslint-disable-next-line no-console
             logger.info(`${debugPrefix}   解析到图片数量:`, { arg0: parsedImages.length, arg1: `(请求 n=${body.n || 1})` });
             if (parsedImages.length === 0 && res.ok) {
               // 响应成功但解析不到图片 - 打印详细诊断信息，便于排查是API返回格式问题还是解析逻辑遗漏
               logger.warn(`${debugPrefix}   ⚠️ HTTP成功但未解析到图片，原始响应:`);
               logger.warn(`${debugPrefix}   响应完整内容前2000字符:`, String(responseText.slice(0, 2000)));
               logger.warn(`${debugPrefix}   响应顶层字段:`, String(Object.keys(data || {}).join(', ')));
               const dataVal = (data as any)?.data;
               if (dataVal) {
                 if (Array.isArray(dataVal)) {
                   logger.warn(`${debugPrefix}   data数组长度:`, { arg0: dataVal.length, arg1: dataVal[0] ? `首个元素keys: ${Object.keys(dataVal[0]).join(', ')}` : '空' });
                 } else if (typeof dataVal === 'object') {
                   logger.warn(`${debugPrefix}   data对象keys:`, String(Object.keys(dataVal).join(', ')));
                 }
               }
             }
             if (parsedImages.length > 0) {
              images = parsedImages;
              successEndpoint = endpoint;
              pushPartialResults(images); // 第 1 张立即显示，不必等补齐完成
              // 2.6：记录 usage / revised_prompt（仅 2.6，其他模型不动）
              if (_isGpt26Task) {
                addUsage((data as any)?.usage);
                const rp = (data as any)?.data?.[0]?.revised_prompt ?? (data as any)?.revised_prompt;
                if (typeof rp === 'string' && rp.trim()) revisedPromptForTask = rp.trim();
                if ((data as any)?.svg_usage) {
                  // eslint-disable-next-line no-console
                  logger.info(`${debugPrefix}   svg_usage（单独按 svg.model 计价）:`, String(JSON.stringify((data as any).svg_usage)));
                }
              }
              successVariantBody = { ...variant.body };
              endpointSucceeded = true;
              // eslint-disable-next-line no-console
              logger.info(`${debugPrefix} ✅ 成功！使用变体: ${variant.label}，端点: ${endpoint}`);

              // 缓存成功配置（端点URL + 变体索引），下次直接命中，跳过探测
              // 按图生图 / 文生图分别缓存，避免互相污染
              const cacheVariantKey = isImageEditMode ? 'cachedImageBodyVariantIndex' : 'cachedTextBodyVariantIndex';
              if (!cachedEndpointUrl || cachedFailures > 0) {
                const updates: Partial<IApiConfig> = {};
                (updates as any)[cacheEndpointKey] = endpoint;
                (updates as any)[cacheVariantKey] = vi;
                (updates as any)[cacheFailuresKey] = 0;
                updateApiConfig(apiConfig.id, updates);
                logger.info(`${debugPrefix} 💾 已缓存[${isImageEditMode ? '图生图' : '文生图'}]端点+变体: ${endpoint} (variant #${vi + 1})`);
              }

              break; // 跳出变体循环
            }
            // 响应成功但没解析到图片，试试下一个变体？不太可能，继续当前 endpoint 的下一个变体也不合理
            lastError = '响应成功但未找到图片数据（已尝试多种解析格式）';
            lastFullError = responseText;
            // 这种情况继续试下一个变体也没意义，跳出当前 endpoint
            break;
          } catch (e) {
            // 网络异常（CORS / 超时 等）
            const errMsg = String(e instanceof Error ? e.message : e);
            const isAbort = e instanceof Error && e.name === 'AbortError';
            // eslint-disable-next-line no-console
            logger.error(`${debugPrefix}   ❌ 请求异常:`, { errMsg: errMsg, e: e });

             if (isAbort) {
               lastError = `请求超时（已等待 ${GENERATE_TIMEOUT_MS / 1000} 秒）。4K/高质量大图生成可能需要更长时间，API 可能仍在后台处理中（已扣费）。请稍后在API后台查看结果，或降低分辨率/质量后重试。`;
               lastFullError = errMsg;
               break; // 超时跳出变体循环
             }

            if (
              errMsg.includes('Failed to fetch') ||
              errMsg.includes('NetworkError') ||
              errMsg.includes('TypeError: Failed to fetch') ||
              errMsg.toLowerCase().includes('cors') ||
              errMsg.includes('Load failed')
            ) {
              lastError = '网络错误/CORS跨域限制：浏览器无法直接请求该API。请检查API地址是否正确，或使用代理/在服务端转发请求，或配置API服务端允许跨域(CORS)。';
              lastFullError = errMsg;
              // 网络/CORS 失败：请求可能已到达服务器并计费，继续尝试其他端点只会重复扣费，
              // 立即终止所有端点/变体重试（triedEndpoints 置顶让外层 endpoint 循环结束）
              triedEndpoints = endpoints.length + 1;
              break; // CORS 错误不用试变体了，且不再尝试其他端点
            }

            // 如果是 HTTP 开头的错误（我们自己 throw 的），继续降级或换下一个 endpoint
            if (e instanceof Error && e.message.startsWith('HTTP')) {
              // 内容安全策略拒绝（451）等：重试其他端点必再被拒且重复计费，终止所有端点
              if (e.message.includes('451') || /content safety|safety policy|rejected by the content/i.test(e.message)) {
                triedEndpoints = endpoints.length + 1;
                break;
              }
              // 无可用渠道（503 / 无可用渠道 / no available distributor/channel）：必再失败且已计费，终止所有端点
              if (e.message.includes('503') || /无可用渠道|no available distributor|no available channel|channel not available/i.test(e.message)) {
                triedEndpoints = endpoints.length + 1;
                break;
              }
              // 这里是从 if (!res.ok) 分支 throw 出来的，已经处理过了
              // 如果还有下一个 endpoint，让外层继续
              break;
            }

            throw e;
          }
        }

        if (endpointSucceeded) break; // 跳出 endpoint 循环
        // 已判定本次必须终止（n>1 不支持 / CORS / 内容安全 / 无渠道等，统一用 triedEndpoints 置顶标记），不再试下一个端点
        if (triedEndpoints > endpoints.length) break;
      }


      // ===== 数量不足补齐：只要请求张数 > 已返回张数，就强制循环请求剩余张数 =====
      // 注意：补齐时 n=1，其他所有参数（含参考图）与成功请求保持完全一致
      const expectedCount = requestedCount;  // 用本次实际请求张数，避免追加模式下多扣费
      logger.info(`${debugPrefix} 📊 补齐检查：images.length=${images.length}, expectedCount=${expectedCount}(请求n=${requestedCount}, 总imageCount=${task.imageCount}), successEndpoint=${successEndpoint || '(空)'}`);
      if (images.length > 0 && images.length < expectedCount) {
        const remaining = expectedCount - images.length;
        // 如果 successEndpoint 为空，使用第一个端点兜底
        let fillEndpoint = successEndpoint || endpoints[0] || effectiveEndpoints[0] || '';
        // 补齐端点也做规范化
        if (fillEndpoint.endsWith('/images/edit') && !fillEndpoint.endsWith('/images/edits')) {
          fillEndpoint = fillEndpoint.replace(/\/images\/edit$/, '/images/edits');
        }
        logger.info(`${debugPrefix} 🔄 数量不足（已有 ${images.length}/${expectedCount}），强制补齐剩余 ${remaining} 张...`);
        logger.info(`${debugPrefix}    补齐端点: ${fillEndpoint}`);
        logger.info(`${debugPrefix}    图生图模式: ${isImageEditMode ? '是' : '否'}`);
        if (isImageEditMode) {
          logger.info(`${debugPrefix}    参考图数量: ${imageEditFiles.length}张`);
          logger.info(`${debugPrefix}    参考图大小: ${imageEditFiles.map(f => (f.size / 1024).toFixed(1) + 'KB').join(', ')}`);
        }

        // 用成功时的变体 body（n 改为 1），保持其他参数不变
        const successVariantBodyForFill: Record<string, unknown> = successVariantBody
          ? { ...successVariantBody, n: 1 }
          : { ...bodyVariants[0].body, n: 1 };

        // 逐张 n=1 补齐（并发）：上游 n>1 支持参差，逐张最稳；并发只为缩短等待
        const cfgForFill = apiConfig; // 闭包捕获（TS 在嵌套函数里无法缩窄 nullable）
        let fillCursor = 0;
        const runOneFill = async (): Promise<boolean> => {
          const i = fillCursor++;
          let singleSuccess = false;
          try {
            let reqBody: BodyInit;
            const reqHeaders: Record<string, string> = {
              'Authorization': `Bearer ${cfgForFill.apiKey}`,
              'Accept': 'application/json',
            };

            const isGenEndpoint = fillEndpoint.includes('/images/generations');
            const isEditEndpoint = fillEndpoint.includes('/images/edit');
            const isVarEndpoint = fillEndpoint.includes('/images/variations');
            const isImagesEndpoint = isGenEndpoint || isEditEndpoint || isVarEndpoint;
            const useImageEdit = isImageEditMode && isImagesEndpoint && imageEditFiles.length > 0;

            if (useImageEdit) {
              // 图生图补齐：使用缓存策略的字段名和格式（与主请求成功配置一致）
              const strategy = cfgForFill.cachedImageEditStrategy;
              const fieldName = successFieldName || strategy?.fieldName || (isVarEndpoint ? 'image' : 'images');
              const format = successMode ? (successMode.includes('json') || successMode === 'chat' ? 'json' : 'formdata') : (strategy?.format || 'formdata');
              const extraParams = Object.keys(successExtraParams).length > 0 ? successExtraParams : (strategy?.extraParams || {});

              logger.info(`${debugPrefix}    补齐 [${i + 1}/${remaining}]: 图生图 mode=${format}, field=${fieldName}`);

              if (format === 'json') {
                // JSON + base64 方式
                const jsonBody: Record<string, unknown> = { ...successVariantBodyForFill };
                // 【隔离边界】gemini/nano-banana 双槽补齐同样走"拼图单图"（generations 单图一次只出1张，
                // 与主请求一致，避免多图 images 数组丢图2导致换装错；每次补齐 n 已强制为 1）
                if (isDualSlotTryon && dualIsGoogle && imageEditBase64List.length >= 2) {
                  const composed = await composeTwoImagesToSingle(imageEditBase64List, 768, debugPrefix);
                  if (composed) {
                    jsonBody[fieldName] = composed;
                    if (jsonBody.n !== undefined) jsonBody.n = 1;
                    // eslint-disable-next-line no-console
                    logger.info(`${debugPrefix}    🧩 补齐：双槽 gemini 已合成单图上传（上款式/下模特），n 强制为 1`);
                  } else if (imageEditBase64List.length === 1) {
                    jsonBody[fieldName] = imageEditBase64List[0];
                  }
                } else if (imageEditBase64List.length === 1) {
                  jsonBody[fieldName] = imageEditBase64List[0];
                } else if (isDualSlotTryon && dualIsVolc) {
                  jsonBody.image = imageEditBase64List.slice(0, 14);
                } else {
                  jsonBody.images = imageEditBase64List;
                  jsonBody[fieldName] = imageEditBase64List[0];
                }
                // 双槽：用 slot 感知结构化指令兜底；否则维持泛化编号
                const fillDualInstr = buildDualSlotInstruction();
                if (fillDualInstr && jsonBody.prompt) {
                  jsonBody.prompt = fillDualInstr + String(jsonBody.prompt);
                } else if (imageEditBase64List.length > 1 && jsonBody.prompt) {
                  const refLabels = Array.from({ length: imageEditBase64List.length }, (_, k) => `参考图${k + 1}`).join('、');
                  jsonBody.prompt = `[共 ${imageEditBase64List.length} 张参考图：${refLabels}，按顺序排列]\n${String(jsonBody.prompt)}`;
                }
                for (const [k, v] of Object.entries(extraParams)) {
                  if (k.startsWith('__')) continue;
                  jsonBody[k] = v;
                }
                reqHeaders['Content-Type'] = 'application/json';
                reqBody = JSON.stringify(jsonBody);
              } else {
                // FormData 方式
                const fd = new FormData();
                imageEditFiles.forEach((file) => {
                  fd.append(fieldName, file, file.name);
                });
                // 多图时不追加 images[0]/image_0 等冗余字段，避免后端解析错误
                // edits 端点加 mask（全透明）
                if (extraParams.__useMask === 'true') {
                  // gpt-image-2.6 专属：补齐/多张时也带用户真实蒙版（转成官方"透明=重绘"语义）
                  if (_isGpt26Task && task.maskEnabled && task.maskDataUrl) {
                    try {
                      let mf = await maskDataUrlToOpenAIFile(task.maskDataUrl);
                      if (imageEditFiles.length > 0) {
                        const t = await getImageNaturalSize(imageEditFiles[0]);
                        mf = await resizeMaskFile(mf, t.width, t.height);
                      }
                      fd.append('mask', mf, mf.name);
                    } catch (e) {
                      logger.warn(`${debugPrefix}   ⚠️ 2.6 补齐蒙版解析失败，回退全透明mask:`, String(e));
                      const mask = await getMaskFile(maskFileCache);
                      fd.append('mask', mask, mask.name);
                    }
                  } else {
                    const mask = await getMaskFile(maskFileCache);
                    fd.append('mask', mask, mask.name);
                  }
                }
                if (!isVarEndpoint) {
                  let promptText = String(successVariantBodyForFill.prompt || '');
                  const fillDualInstr = buildDualSlotInstruction();
                  if (fillDualInstr) {
                    promptText = fillDualInstr + promptText;
                  } else if (imageEditFiles.length > 1) {
                    const refLabels = Array.from({ length: imageEditFiles.length }, (_, k) => `参考图${k + 1}`).join('、');
                    promptText = `[共 ${imageEditFiles.length} 张参考图：${refLabels}，按顺序排列]\n${promptText}`;
                  }
                  const colorSuffix = buildColorPreserveSuffix();
                  if (colorSuffix) promptText = promptText + colorSuffix;
                  fd.append('prompt', promptText);
                }
                // 双槽 gpt-image 补齐：不再发 input_fidelity（非 OpenAI 标准，fuyao47 等中转会 400）
                if (isDualSlotTryon && dualIsOpenAIImage) {
                  // input_fidelity 已移除：多张 image 参考图已锁定身份
                }
                fd.append('model', String(successVariantBodyForFill.model || ''));
                if (successVariantBodyForFill.n !== undefined) fd.append('n', '1');
                if (successVariantBodyForFill.size) fd.append('size', String(successVariantBodyForFill.size));
                if (successVariantBodyForFill.quality) fd.append('quality', String(successVariantBodyForFill.quality));
                if (successVariantBodyForFill.negative_prompt) fd.append('negative_prompt', String(successVariantBodyForFill.negative_prompt));
                // 补齐同样必须带 background，否则补齐图与主图背景不一致（透明失效）
                if (successVariantBodyForFill.background) fd.append('background', String(successVariantBodyForFill.background));
                // ===== gpt-image-2.6 补齐保持主请求一致（仅 body 中有值时 append，避免补齐图与主图规格不一致） =====
                if (successVariantBodyForFill.complexity) fd.append('complexity', String(successVariantBodyForFill.complexity));
                if (successVariantBodyForFill.output_format) fd.append('output_format', String(successVariantBodyForFill.output_format));
                if (successVariantBodyForFill.output_compression !== undefined) fd.append('output_compression', String(successVariantBodyForFill.output_compression));
                if (successVariantBodyForFill.frame_count !== undefined) fd.append('frame_count', String(successVariantBodyForFill.frame_count));
                if (successVariantBodyForFill.frame_duration_ms !== undefined) fd.append('frame_duration_ms', String(successVariantBodyForFill.frame_duration_ms));
                if (isGpt26Model && task.markupDataUrl && !(task.maskEnabled && task.maskDataUrl)) {
                  try {
                    const mkFile = await maskDataUrlToFile(task.markupDataUrl);
                    fd.append('markup', mkFile, 'markup.png');
                  } catch { /* markup 注入失败不影响补齐 */ }
                }
                for (const [k, v] of Object.entries(extraParams)) {
                  if (k.startsWith('__')) continue;
                  fd.append(k, v);
                }
                reqBody = fd;
              }
            } else {
              // 文生图补齐
              logger.info(`${debugPrefix}    补齐 [${i + 1}/${remaining}]: 文生图`);
              reqHeaders['Content-Type'] = 'application/json';
              reqBody = JSON.stringify(successVariantBodyForFill);
            }

            const res = await fetchWithTimeout(fillEndpoint, {
              method: 'POST',
              mode: 'cors',
              headers: reqHeaders,
              body: reqBody,
            });

            if (res.ok) {
              const text = await res.text();
              let data: any = null;
              try { data = JSON.parse(text); } catch { /* ignore */ }
              const parsed = parseImagesFromResponse(data, b64MimeForOutputFormat(successVariantBodyForFill?.output_format));
              if (parsed.length > 0) {
                images.push(...parsed);
                singleSuccess = true;
                pushPartialResults(images); // 逐张即时显示
                if (_isGpt26Task) addUsage((data as any)?.usage);
                logger.info(`${debugPrefix}    补齐 [${i + 1}/${remaining}] 成功，返回 ${parsed.length} 张`);
              } else {
                logger.warn(`${debugPrefix}    补齐 [${i + 1}/${remaining}] 响应成功但未解析到图片，原文前400字:`, String(text).slice(0, 400));
              }
            } else {
              const errText = await res.text().catch(() => '');
              logger.warn(`${debugPrefix}    补齐 [${i + 1}/${remaining}] 失败: HTTP ${res.status} ${String(errText).slice(0, 400)}`);
            }
          } catch (e) {
            if (e instanceof Error && e.name === 'AbortError') {
              logger.warn(`${debugPrefix}    补齐 [${i + 1}/${remaining}] 超时（已等 ${GENERATE_TIMEOUT_MS / 1000}s）：上游可能已出图并扣费，请到 API 后台核对后再决定是否重试`);
            } else {
              logger.warn(`${debugPrefix}    补齐 [${i + 1}/${remaining}] 请求异常:`, String(e));
            }
          }
          return singleSuccess;
        };
        // 参数已由主请求验证过（successVariantBody 就是成功那一版），这里不再串行探路，直接并发补齐剩余张数。
        // 4K/大图并发太高易被上游限流（429），大图走 2 路，常规走 3 路。
        const conc = Math.min(width * height >= 3000000 ? 2 : 3, remaining);
        let cursor = 0;
        let stopped = false;
        const worker = async () => {
          while (!stopped && cursor < remaining) {
            cursor++;
            const ok = await runOneFill();
            if (!ok) stopped = true;
          }
        };
        await Promise.all(Array.from({ length: conc }, () => worker()));
        logger.info(`${debugPrefix} 补齐完成，当前共 ${images.length} 张图片`);
      }

      // ===== n > 1 降级处理：循环调用 n 次 n=1 =====
      if (images.length === 0 && (task.imageCount || 1) > 1) {
        const count = task.imageCount || 1;
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} 🔄 启用 n=1 降级模式，将循环调用 ${count} 次...`);

        // 用 n=1 重新生成变体列表（去掉 n>1 的那一级，因为 n 已经是 1 了）
        const singleBodyBase = { ...body, n: 1 };
        const singleVariants = buildBodyVariants(singleBodyBase);
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} 降级请求 n=1 变体数:`, String(singleVariants.length));

        // 每张独立请求（n=1）：首张串行验证参数，其余并发（最多 3 路），避免 N 张串行等待
        const cfgForDegrade = apiConfig;
        const runOneDegraded = async (i: number): Promise<boolean> => {
          let singleSuccess = false;

          for (const endpoint of endpoints) {
                // eslint-disable-next-line no-console
            logger.info(`${debugPrefix} 降级调用 [${i + 1}/${count}]: ${endpoint}`);

            for (let vi = 0; vi < singleVariants.length; vi++) {
              const variant = singleVariants[vi];
              // eslint-disable-next-line no-console
              logger.info(`${debugPrefix}   变体 [${vi + 1}/${singleVariants.length}]: ${variant.label}`);

              try {
                let singleRequestBody: BodyInit;
                const singleRequestHeaders: Record<string, string> = {
                  'Authorization': `Bearer ${cfgForDegrade.apiKey}`,
                  'Accept': 'application/json',
                };
                const isSingleEditEndpoint =
                  endpoint.includes('/images/edit') ||
                  endpoint.includes('/images/edits') ||
                  endpoint.includes('/images/variations') ||
                  endpoint.includes('/images/variation');
                const isSingleImagesEndpoint =
                  endpoint.includes('/images/edit') ||
                  endpoint.includes('/images/edits') ||
                  endpoint.includes('/images/variations') ||
                  endpoint.includes('/images/variation') ||
                  endpoint.includes('/images/generations');
                const useSingleImageEdit = isImageEditMode && isSingleImagesEndpoint && imageEditFiles.length > 0;

                if (useSingleImageEdit) {
                  const fd = new FormData();
                  // 字段名优先用主请求已验证成功的策略字段名（很多中转只认 image / images 其中一个），
                  // 其次用历史缓存字段名，最后兜底 images
                  const singleFieldName =
                    cfgForDegrade.cachedImageEditStrategy?.fieldName ||
                    cfgForDegrade.cachedImageEditField ||
                    'images';
                  // 遍历所有参考图多次 append（标准多文件上传）
                  imageEditFiles.forEach((file, idx) => {
                    fd.append(singleFieldName, file, file.name);
                  });
                  // 多图时不追加 images[0]/image_0 等冗余字段，避免后端解析错误
                  // variations 不需要 prompt
                  if (!endpoint.includes('/images/variations')) {
                    let promptText = String(variant.body.prompt || '');
                    const singleDualInstr = buildDualSlotInstruction();
                    if (singleDualInstr) {
                      promptText = singleDualInstr + promptText;
                    } else if (imageEditFiles.length > 1) {
                      const refLabels = Array.from({ length: imageEditFiles.length }, (_, i) => `参考图${i + 1}`).join('、');
                      promptText = `[共 ${imageEditFiles.length} 张参考图：${refLabels}，按顺序排列]\n${promptText}`;
                    }
                    const colorSuffix = buildColorPreserveSuffix();
                    if (colorSuffix) promptText = promptText + colorSuffix;
                    fd.append('prompt', promptText);
                  }
                  fd.append('model', String(variant.body.model || ''));
                  if (variant.body.n !== undefined) fd.append('n', String(variant.body.n));
                  if (variant.body.size) fd.append('size', String(variant.body.size));
                  if (variant.body.quality) fd.append('quality', String(variant.body.quality));
                  if (variant.body.negative_prompt) fd.append('negative_prompt', String(variant.body.negative_prompt));
                  // 加入图生图强度参数
                  const singleStrength = (cfgForDegrade.imageEditStrength ?? 0.75).toString();
                  if (endpoint.includes('/images/generations')) {
                    fd.append('mode', 'image-to-image');
                    fd.append('image_weight', singleStrength);
                  } else if (endpoint.includes('/images/edit')) {
                    fd.append('strength', singleStrength);
                  }
                  // 双槽 gpt-image：不再发 input_fidelity（非 OpenAI 标准，fuyao47 等中转会 400）
                  if (isDualSlotTryon && dualIsOpenAIImage) {
                    // input_fidelity 已移除：多张 image 参考图已锁定身份
                  }
                  singleRequestBody = fd;
                } else {
                  singleRequestHeaders['Content-Type'] = 'application/json';
                  singleRequestBody = JSON.stringify(variant.body);
                }

                const res = await fetchWithTimeout(endpoint, {
                  method: 'POST',
                  mode: 'cors',
                  headers: singleRequestHeaders,
                  body: singleRequestBody,
                });

                const responseText = await res.text();
                // eslint-disable-next-line no-console
                logger.info(`${debugPrefix}   状态:`, { arg0: res.status, arg1: '完整响应:', responseText: responseText });

                if (!res.ok) {
                  const errInfo = parseErrorDetail(responseText);
                  let errMsg = errInfo.message || errInfo.full.slice(0, 300);
                  if (res.status === 404) {
                    errMsg = `${errMsg || 'Invalid URL'}（请求地址: ${endpoint}）\nAPI路径不存在，请检查Base URL是否正确`;
                  }
                  lastError = `HTTP ${res.status}${errInfo.code ? ` [${errInfo.code}]` : ''}: ${errMsg}`;
                  lastFullError = responseText;

                  // 404/401/405：换下一个 endpoint
                  if (res.status === 404 || res.status === 401 || res.status === 405) {
                    break; // 跳出变体循环，试下一个 endpoint
                  }
                  // invalid_request：尝试下一个变体
                  if (isInvalidRequestError(res.status, errInfo) && vi < singleVariants.length - 1) {
                    continue;
                  }
                  // 其他错误：试下一个 endpoint
                  break;
                }

                // 成功：解析图片（n=1降级模式仍需提取所有返回图片，避免API返回多张但只取1张）
                let data: any = null;
                try { data = JSON.parse(responseText); } catch { /* 忽略 */ }

                const parsedImages = parseImagesFromResponse(data, b64MimeForOutputFormat(variant.body?.output_format));
                 if (parsedImages.length === 0 && res.ok) {
                   logger.warn(`${debugPrefix}   ⚠️ n=1降级模式 HTTP成功但未解析到图片，原始响应前2000字:`);
                   logger.warn(`${debugPrefix}   ${String(responseText.slice(0, 2000))}`);
                 }
                 if (parsedImages.length > 0) {
                   images.push(...parsedImages);
                   singleSuccess = true;
                   successEndpoint = endpoint;
                   pushPartialResults(images); // 逐张即时显示
                   // eslint-disable-next-line no-console
                   logger.info(`${debugPrefix}   降级 [${i + 1}/${count}] 解析到 ${parsedImages.length} 张图片`);
                   break;
                 }
                 if (singleSuccess) break; // 变体成功，跳出变体循环
              } catch (fetchErr) {
                const fetchMsg = String(fetchErr instanceof Error ? fetchErr.message : fetchErr);
                const isAbort = fetchErr instanceof Error && fetchErr.name === 'AbortError';
                 if (isAbort) {
                   lastError = `请求超时（已等待 ${GENERATE_TIMEOUT_MS / 1000} 秒）。4K/高质量大图生成可能需要更长时间，API 可能仍在后台处理中（已扣费）。请稍后在API后台查看结果，或降低分辨率/质量后重试。`;
                   lastFullError = fetchMsg;
                       break; // 超时跳出变体循环
                 }
                if (fetchMsg.includes('Failed to fetch') || fetchMsg.includes('CORS') || fetchMsg.includes('NetworkError') || fetchMsg.includes('Load failed')) {
                  lastError = '网络错误/CORS跨域限制：浏览器无法直接请求该API。请检查API地址是否正确，或使用代理/在服务端转发请求，或配置API服务端允许跨域(CORS)。';
                  lastFullError = fetchMsg;
                  // 网络/CORS 失败：请求可能已计费，终止所有端点/变体重试，避免重复扣费
                  if (typeof triedEndpoints === 'number') triedEndpoints = endpoints.length + 1;
                  break; // CORS 跳出变体循环，且不再尝试其他端点
                }
              }
            }
            if (singleSuccess) break; // endpoint 成功，跳出 endpoint 循环
          }
          return singleSuccess;
        };

        // 首张串行：参数/端点不正确时只失败一次；成功后剩余张数并发补齐
        const firstDegradedOk = await runOneDegraded(0);
        if (firstDegradedOk && count > 1) {
          const restCount = count - 1;
          const conc = Math.min(3, restCount);
          let cursor = 0;
          let stopped = false;
          const worker = async () => {
            while (!stopped && cursor < restCount) {
              const idx = cursor++;
              const ok = await runOneDegraded(idx + 1);
              if (!ok) stopped = true;
            }
          };
          await Promise.all(Array.from({ length: conc }, () => worker()));
        }
        logger.info(`${debugPrefix} 降级模式完成，共获得 ${images.length} 张图片`);
      }

      if (images.length === 0) {
        // eslint-disable-next-line no-console
        logger.error(`${debugPrefix} ❌ 所有端点都失败了，最后错误:`, String(lastError));

        // 如果用了缓存端点且失败，增加失败计数；404/端点不存在立即清除，其他错误累计2次清除
        if (hasEndpointCache && cachedEndpointUrl) {
          const failCount = cachedFailures + 1;
          const isEndpointNotFound = lastError && (
            lastError.includes('404') ||
            lastError.includes('Invalid URL') ||
            lastError.includes('not found') ||
            lastError.includes('Cannot POST')
          );
          if (isEndpointNotFound || failCount >= 2) {
            const updates: Partial<IApiConfig> = {};
            const variantKey = isImageEditMode ? 'cachedImageBodyVariantIndex' : 'cachedTextBodyVariantIndex';
            (updates as any)[cacheEndpointKey] = undefined;
            (updates as any)[variantKey] = undefined;
            (updates as any)[cacheFailuresKey] = 0;
            updateApiConfig(apiConfig.id, updates);
            logger.info(`${debugPrefix} 🗑️ [${isImageEditMode ? '图生图' : '文生图'}]端点缓存已失败${failCount}次，已清除，下次将重新探测`);
          } else {
            const updates: Partial<IApiConfig> = {};
            (updates as any)[cacheFailuresKey] = failCount;
            updateApiConfig(apiConfig.id, updates);
            logger.info(`${debugPrefix} ⚠️ [${isImageEditMode ? '图生图' : '文生图'}]端点缓存失败，累计: ${failCount}/2`);
          }
        }

        // 图生图模式下失败，按失败原因归类提示，避免把"渠道临时不可用(503)"误判成"模型不支持图生图"
        if (isImageEditMode) {
          const channelNote = '上游渠道暂时不可用（503/502/500 或无可用渠道）：通常是该 API 分组下编辑(edits)渠道掉线或临时熔断，不代表模型不支持图生图。可稍后重试；若持续，请到「API接口」页检查该分组渠道/余额，或更换模型与 API 配置。';
          const endpointNote = '图生图端点在该 API 上返回 404/401/405：该中转可能未开放图生图(edits)接口，请检查 API 配置或更换支持图生图的模型。';
          const paramNote = '图生图请求被上游按参数拒绝：请核对参考图格式/大小及所选分辨率、质量后重试。';
          const networkNote = '请求连接被中断（Failed to fetch / 空响应）：已验证网关域名可达、跨域预检放行，问题出在图生图(edits)上游渠道或上传链路。文生图能出不代表图生图渠道可用；可换一个 API 配置/模型验证，或检查本机代理与网络。';
          const fallbackNote = '图生图失败，所有图生图端点均不可用；请检查 API 是否支持图生图功能，或尝试切换模型。';
          const reasonNotes: Record<string, string> = {
            channel: channelNote,
            endpoint: endpointNote,
            param: paramNote,
            network: networkNote,
          };
          const reasonNote = reasonNotes[lastFailureReason] || fallbackNote;
          const imgErr = lastError ? `${lastError}\n\n（${reasonNote}）` : reasonNote;
          throw new Error(imgErr);
        }

        throw new Error(lastError || '生成失败，未返回图片');
      }

      // eslint-disable-next-line no-console
      logger.info(`${debugPrefix} ✅ 生成成功！共 ${images.length} 张图片，成功端点:`, String(successEndpoint));

      // 数量一致性检查：API返回数量 vs 请求数量
      if (images.length !== expectedCount) {
        // eslint-disable-next-line no-console
        logger.warn(`${debugPrefix} ⚠️ 数量不一致: 请求 n=${expectedCount}，实际返回 ${images.length} 张`);
        // 部分成功也要明确告知，避免用户以为"整批都没出来"
        if (images.length > 0 && images.length < expectedCount) {
          toast.info(`已生成 ${images.length}/${expectedCount} 张，剩余张数未返回（多为补齐超时或渠道限并发），已成功的图片已保留`);
        }
      }

      // 截取前 n 张图片（有些 API 可能忽略 n 参数，返回默认数量）
      if (images.length > expectedCount) {
        // eslint-disable-next-line no-console
        logger.info(`${debugPrefix} ✂️ 返回图片 ${images.length} 张，截取前 ${expectedCount} 张` +
          `（API 可能忽略了 n 参数）`);
        images = images.slice(0, expectedCount);
      }

      // 如果是图生图模式但成功端点不是 edit/variations/generations 传图，给出警告
      if (isImageEditMode && successEndpoint) {
        const isImageEditEndpoint =
          successEndpoint.includes('/images/edit') ||
          successEndpoint.includes('/images/variations') ||
          successEndpoint.includes('/images/generations');
        if (!isImageEditEndpoint) {
          // eslint-disable-next-line no-console
          logger.warn(`${debugPrefix} ⚠️ 图生图模式但最终成功端点不是图生图路径: ${successEndpoint}`);
        }
      }

      // 自动校色：检测泛红/偏色并自动校正白平衡（生成后后处理）
      const autoCorrectImage = async (url: string): Promise<string> => {
        if (!task.autoCorrectColor) return url;
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const im = new Image();
            im.onload = () => resolve(im);
            im.onerror = reject;
            im.src = url;
          });
          const canvas = document.createElement('canvas');
          const maxW = 1024;
          const scale = Math.min(1, maxW / img.width);
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          const ctx = canvas.getContext('2d');
          if (!ctx) return url;
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const pixels = data.data;
          // 采样计算平均 R/G/B
          let sumR = 0, sumG = 0, sumB = 0, count = 0;
          for (let i = 0; i < pixels.length; i += 40) {
            sumR += pixels[i]; sumG += pixels[i + 1]; sumB += pixels[i + 2]; count++;
          }
          const avgR = sumR / count, avgG = sumG / count, avgB = sumB / count;
          const neutral = (avgG + avgB) / 2;
          const redShift = avgR - neutral;
          if (redShift > 8) {
            // 泛红：将 R 通道拉回接近中性
            const factor = neutral / avgR;
            for (let i = 0; i < pixels.length; i += 4) {
              pixels[i] = Math.min(255, pixels[i] * factor);
            }
            ctx.putImageData(data, 0, 0);
            // eslint-disable-next-line no-console
            logger.info(`${debugPrefix} 🎨 自动校色：检测到泛红(偏移${redShift.toFixed(1)})，已校正白平衡`);
            return await new Promise<string>((resolve) => {
              canvas.toBlob((blob) => {
                if (blob) resolve(URL.createObjectURL(blob)); else resolve(url);
              }, 'image/jpeg', 0.92);
            });
          }
          return url;
        } catch {
          return url;
        }
      };

      const processedImages = task.autoCorrectColor
        ? await Promise.all(images.map((url) => autoCorrectImage(url)))
        : images;

      const newResults = processedImages.map((url: string, i: number) => ({
        id: `r_${Date.now()}_${i}`,
        url,
        model: task.model,
        prompt: task.prompt,
        createdAt: Date.now(),
        width,
        height,
      }));

      if (apiConfig) markChannelHealthy(apiConfig.id);
      // 2.6 专属：把本次 usage 与估算费用写回任务（供任务面板核对，其他模型不写）
      const gpt26UsageUpdate: Partial<ITask> = {};
      if (_isGpt26Task && usageAcc) {
        const acc = usageAcc as { input: number; output: number; text: number; image: number };
        gpt26UsageUpdate.lastUsage = {
          inputTokens: acc.input,
          outputTokens: acc.output,
          totalTokens: acc.input + acc.output,
          textTokens: acc.text,
          imageTokens: acc.image,
          // 官方单价：输出图 $30/M token，参考图输入 $8/M，文本输入 $5/M
          costUsd: (acc.output * 30 + acc.image * 8 + acc.text * 5) / 1e6,
        };
      }
      if (_isGpt26Task && revisedPromptForTask) gpt26UsageUpdate.revisedPrompt = revisedPromptForTask;
      setTasks(prev => prev.map(t => {
        if (t.id === taskId) {
          const combinedResults = append
            ? [...t.results.filter(r => !String(r.id).startsWith('partial_')), ...newResults]
            : newResults;
          return {
            ...t,
            ...gpt26UsageUpdate,
            status: 'completed',
            results: combinedResults.slice(0, 20),
            errorMsg: undefined,
            completedAt: Date.now(),
            durationMs: Date.now() - (t.startedAt || generateStartTime),
          };
        }
        return t;
      }));
    } catch (error) {
      const errorMsg = String(error instanceof Error ? error.message : error);
      // eslint-disable-next-line no-console
      logger.error(`${debugPrefix} ❌ 生成失败:`, { errorMsg: errorMsg, error: error });
      // eslint-disable-next-line no-console
      logger.error(`${debugPrefix} 完整错误详情:`, String({
        error,
        lastError,
        lastFullError,
        task: { id: task?.id, model: task?.model, ratio: task?.ratio, quality: task?.quality, imageCount: task?.imageCount },
        apiConfig: apiConfig ? { id: apiConfig.id, type: apiConfig.type, baseUrl: apiConfig.baseUrl } : null,
      }));
      logger.error('Generate failed:', errorMsg);

      // 连接层中断（Failed to fetch / 空响应 / 超时 / 跨域预检失败）：未走到上游业务响应
      if (!lastFailureReason && /failed to fetch|empty response|ERR_EMPTY|网络错误|CORS|network|abort|timeout|超时|中断/i.test(errorMsg)) {
        lastFailureReason = 'network';
      }

      // ② 错误分类：归类为可读文案 + 修复建议
      const cls = classifyError(`${errorMsg}\n${lastError || ''}`);
      // ③ 渠道自动规避：5xx / 网络 / CORS / 无渠道 类错误标记该渠道不健康（冷却后自动恢复）
      const errCombined = `${lastError || ''} ${errorMsg}`;
      if (apiConfig && (/\bhttp 5\d\d\b/i.test(errCombined) || /网络错误|CORS|failed to fetch|无可用渠道/i.test(errCombined))) {
        markChannelUnhealthy(apiConfig.id);
      }

      // 拼接错误信息：分类标签 + 原始信息 + 修复建议 + 完整响应原文（如果有）
      let displayError = `${cls.label}：${errorMsg}`;
      if (cls.advice) displayError = `${displayError}\n\n💡 ${cls.advice}`;
      if (lastFullError && lastFullError !== errorMsg) {
        displayError = `${displayError}\n\n完整响应：${lastFullError}`;
      }

      setTasks(prev => prev.map(t => t.id === taskId ? {
        ...t,
        // 失败时清掉逐张写回的临时结果，避免残留"幽灵图"
        results: t.results.filter(r => !String(r.id).startsWith('partial_')),
        status: 'failed',
        errorMsg: displayError,
        completedAt: Date.now(),
        durationMs: Date.now() - (t.startedAt || generateStartTime),
      } : t));
    } finally {
      // ① 释放任务级锁
      generatingTaskIdsRef.current.delete(taskId);
    }
  }, [tasksRef, apiConfigs, allModels, findApiConfigForModel, markChannelUnhealthy, markChannelHealthy]);

  const batchGenerate = useCallback(async (startIndex: number, endIndex: number, concurrency: number) => {
    const targetTasks = projectTasks
      .filter(t => t.enabled && t.index >= startIndex && t.index <= endIndex && t.status !== 'generating')
      .sort((a, b) => a.index - b.index);

    if (targetTasks.length === 0) return;

    const maxConcurrency = Math.max(1, Math.min(20, concurrency));
    let activeCount = 0;
    let cursor = 0;

    // 并发控制器：同时启动 maxConcurrency 个 worker，每个完成后立即取下一个任务
    await new Promise<void>((resolve) => {
      const startNext = () => {
        while (cursor < targetTasks.length && activeCount < maxConcurrency) {
          const task = targetTasks[cursor++];
          activeCount++;
          generateTask(task.id, false)
            .catch(() => {
              // 单个任务失败不影响其他任务，错误已在 generateTask 内处理
            })
            .finally(() => {
              activeCount--;
              startNext();
            });
        }
        if (activeCount === 0 && cursor >= targetTasks.length) {
          resolve();
        }
      };
      startNext();
    });
  }, [projectTasks, generateTask]);

  // ---- Models ----
  const setActiveModels = useCallback((models: IModel[]) => {
    setActiveModelsState(models);
  }, []);

  const getResolutionsForModel = useCallback((modelId: string) => {
    // 视频模型：返回视频比例（16:9 / 9:16 / 1:1）
    if (modelId.startsWith('kling') || modelId.includes('seedance')) {
      return VIDEO_MODELS.find(m => m.id === modelId)?.resolutions || ['16:9 横屏', '9:16 竖屏', '1:1 方形'];
    }
    const key = matchModelPresetKey(modelId);
    if (key) return MODEL_RESOLUTIONS[key] || MODEL_RESOLUTIONS['flux-1.1-pro'] || [];
    return MODEL_RESOLUTIONS['flux-1.1-pro'] || ['1:1正方形·1024×1024', '3:4竖版·768×1024', '4:3横版·1024×768'];
  }, []);

      const getQualitiesForModel = useCallback((modelId: string) => {
    // 视频模型：视频清晰度档位
    if (modelId.startsWith('kling') || modelId.includes('seedance')) {
      return VIDEO_MODELS.find(m => m.id === modelId)?.qualities || ['1080P 高清', '720P 标准'];
    }
    const s = (modelId || '').toLowerCase();

    // gpt-image-2.6 系列（更精确的匹配放前面）
    if (s.includes('gpt-image-2.6-flare') || s.includes('gpt-image-2.6-sunburst') || s.includes('gpt-image-2-6')) {
      const key = matchModelPresetKey(modelId);
      if (key && MODEL_QUALITIES[key]) return MODEL_QUALITIES[key];
      return MODEL_QUALITIES['gpt-image-2.6-flare'];
    }

    // gpt-image-2.5 系列（更精确的匹配放前面）
    if (s.includes('gpt-image-2.5-flare') || s.includes('gpt-image-2.5-sunburst') || s.includes('gpt-image-2-5')) {
      const key = matchModelPresetKey(modelId);
      if (key && MODEL_QUALITIES[key]) return MODEL_QUALITIES[key];
    }

    // gpt-image-2 系列（不包含 2.5 / 2.6）
    if ((s.includes('gpt-image-2') || s.includes('gpt_image_2')) && !s.includes('gpt-image-2.5') && !s.includes('gpt-image-2-5') && !s.includes('gpt-image-2.6') && !s.includes('gpt-image-2-6')) {
      return MODEL_QUALITIES['gpt-image-2'] || [];
    }

    // 其他模型走原有逻辑
    const key = matchModelPresetKey(modelId);
    if (key && MODEL_QUALITIES[key]) return MODEL_QUALITIES[key];
    return MODEL_QUALITIES['flux-1.1-pro'] || ['Standard', 'High'];
  }, []);
  const getBackgroundsForModel = useCallback((modelId: string) => {
    const key = matchModelPresetKey(modelId);
    return (key && MODEL_BACKGROUNDS[key]) || MODEL_BACKGROUNDS['gpt-image-2.5-flare'] || [];
  }, []);
  // ---- API Config ----
  const updateApiConfig = useCallback((id: string, updates: Partial<IApiConfig>) => {
    setApiConfigsState(prev => prev.map(c => c.id === id ? { ...c, ...updates } : c));
  }, []);

  // 真实请求 API 拉取模型列表（支持分页 + 多格式解析）
  const fetchModelsFromApi = useCallback(async (
    baseUrl: string,
    apiKey: string,
  ): Promise<{ models: IModel[]; total?: number; warnings: string[] }> => {
    const warnings: string[] = [];
    const allRawModels: Map<string, any> = new Map();

    // 标准化 baseUrl：去掉尾部斜杠
    const normalizedBase = baseUrl.replace(/\/+$/, '');
    // 检查是否已含 /v1 后缀，避免重复拼接
    const hasV1Suffix = /\/v1$/.test(normalizedBase);

    // 可能的 models 端点路径
    const endpoints: string[] = [];
    if (hasV1Suffix) {
      // baseUrl 已含 /v1，直接拼 models
      endpoints.push(`${normalizedBase}/models?limit=1000`);
      endpoints.push(`${normalizedBase}/models?per_page=1000`);
      endpoints.push(`${normalizedBase}/models?page_size=1000`);
      endpoints.push(`${normalizedBase}/models`);
      // 也补一个带 /v1 的（防止误判）
      const baseWithoutV1 = normalizedBase.replace(/\/v1$/, '');
      endpoints.push(`${baseWithoutV1}/v1/models?limit=1000`);
      endpoints.push(`${baseWithoutV1}/v1/models`);
    } else {
      // 不带 /v1 先试（有些 API 路径就是 /models）
      endpoints.push(`${normalizedBase}/models?limit=1000`);
      endpoints.push(`${normalizedBase}/models?per_page=1000`);
      endpoints.push(`${normalizedBase}/models?page_size=1000`);
      endpoints.push(`${normalizedBase}/v1/models?limit=1000`);
      endpoints.push(`${normalizedBase}/v1/models?per_page=1000`);
      endpoints.push(`${normalizedBase}/models`);
      endpoints.push(`${normalizedBase}/v1/models`);
    }

    let responseData: any = null;
    let usedEndpoint = '';
    let lastError: string | null = null;

    // 尝试不同端点，找到能返回数据的
    for (const endpoint of endpoints) {
      try {
        logger.info('请求模型列表:', endpoint);
        const res = await fetch(endpoint, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
        });
        if (!res.ok) {
          lastError = `HTTP ${res.status}: ${res.statusText}`;
          continue;
        }
        const data = await res.json();
        logger.info('API 模型列表响应:', JSON.stringify(data).slice(0, 500));
        const models = extractModelsFromResponse(data);
        if (models.length > 0) {
          responseData = data;
          usedEndpoint = endpoint;
          // 去重存入
          for (const m of models) {
            const info = extractModelInfo(m);
            if (info) allRawModels.set(info.id, info);
          }
          break;
        }
        // 如果有数据但没解析出模型，继续试下一个端点
        lastError = '响应中未找到模型数组';
      } catch (e) {
        lastError = String(e);
      }
    }

    if (!responseData) {
      throw new Error(lastError || '无法连接到 API 服务');
    }

    // 检查并处理分页
    let pagination = extractPaginationInfo(responseData);
    let pageCount = 1;
    const maxPages = 20; // 安全上限，防止无限循环

    // 如果有分页且模型数少，继续翻页
    while (pagination.hasMore && pagination.nextPage && pageCount < maxPages) {
      pageCount++;
      const url = new URL(usedEndpoint.split('?')[0]);
      // 添加分页参数
      if (typeof pagination.nextPage === 'number') {
        url.searchParams.set('page', String(pagination.nextPage));
        url.searchParams.set('page_size', '1000');
      } else {
        url.searchParams.set('after', String(pagination.nextPage));
        url.searchParams.set('limit', '1000');
      }
      const nextUrl = url.toString();
      logger.info(`加载第 ${pageCount} 页模型:`, nextUrl);
      try {
        const res = await fetch(nextUrl, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
        });
        if (!res.ok) break;
        const data = await res.json();
        const models = extractModelsFromResponse(data);
        const prevSize = allRawModels.size;
        for (const m of models) {
          const info = extractModelInfo(m);
          if (info) allRawModels.set(info.id, info);
        }
        if (models.length === 0 || allRawModels.size === prevSize) break;
        pagination = extractPaginationInfo(data);
      } catch {
        break;
      }
    }

    // 如果模型数 < 10 且我们知道 total 更大，警告分页可能有问题
    if (pagination.total && allRawModels.size < pagination.total && allRawModels.size < 10) {
      warnings.push(`API 报告共 ${pagination.total} 个模型，但仅加载到 ${allRawModels.size} 个，可能存在分页问题`);
    }
    if (pageCount >= maxPages) {
      warnings.push(`已达到最大页数限制 ${maxPages}，可能未加载全部模型`);
    }

    // 转换为 IModel 格式（按模型名匹配预设分辨率/质量）
    const models: IModel[] = Array.from(allRawModels.values()).map((raw) => {
      const rawId = raw.id || '';
      const rawName = raw.name || rawId;
      const presetKey = matchPresetKeyForModel(rawId, rawName);
      return {
        id: rawId,
        name: rawName,
        apiSource: baseUrl,
        apiType: 'custom' as const,
        resolutions: MODEL_RESOLUTIONS[presetKey] || MODEL_RESOLUTIONS['flux-1.1-pro'] || [],
        qualities: MODEL_QUALITIES[presetKey] || MODEL_QUALITIES['flux-1.1-pro'] || ['Standard', 'High'],
        isActive: false,
        isCustom: true,
      };
    });

    return { models, total: pagination.total, warnings };
  }, []);


  // ==================== 视频生成（可灵 / 即梦 Seedance） ====================
  /** 将 blob/网络图转 data URI（可灵取裸 base64，Seedance 支持 data URI） */
  const imageToBase64 = useCallback(async (url: string): Promise<string> => {
    if (url.startsWith('data:')) return url;
    try {
      const resp = await fetch(url);
      const blob = await resp.blob();
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('图片读取失败'));
        reader.readAsDataURL(blob);
      });
    } catch {
      return url; // 已是公网 URL，直接透传
    }
  }, []);

  const generateVideoTask = useCallback(async (taskId: string) => {
    const task = tasksRef.current.find(t => t.id === taskId);
    if (!task || !task.prompt.trim()) return;
    // ① 任务级锁：仅阻止同一任务重复触发，不同任务可并发
    if (generatingTaskIdsRef.current.has(taskId)) {
      toast.warning('该任务正在生成中，请稍候');
      return;
    }
    generatingTaskIdsRef.current.add(taskId);

    const isKling = task.model.startsWith('kling');
    const apiType = isKling ? 'kling' : 'seedance';
    const apiConfig = apiConfigs.find(c => c.type === apiType && c.baseUrl && c.apiKey && c.status === 'verified');
    if (!apiConfig) {
      updateTask(taskId, { status: 'failed', errorMsg: '未找到可用的视频 API 配置，请先在「API接口」页面配置并验证可灵/即梦视频' });
      return;
    }

    setTasks(prev => prev.map(t => t.id === taskId ? {
      ...t, status: 'generating', errorMsg: undefined, startedAt: Date.now(), completedAt: undefined, durationMs: undefined,
    } : t));

    const startTime = Date.now();
    const durationLimit = getVideoDurationLimit(task.model);
    const durationSec = Math.min(Math.max(task.duration || durationLimit.min, durationLimit.min), durationLimit.max);
    const qualityMode = task.quality?.includes('1080') || task.quality?.includes('高清') ? 'pro' : 'std';
    const ratioKey = task.ratio?.split(' ')[0] || '16:9';
    // 视频参考源解析：外部 URL 直接使用；本地 blob/objectURL 转成 base64 data URL 兜底（可灵/中转可能限制大文件）
    const resolveVideoSource = async (u: string): Promise<string> => {
      if (/^https?:\/\//i.test(u)) return u;
      try {
        const r = await fetch(u);
        const buf = new Uint8Array(await r.arrayBuffer());
        const mime = r.headers.get('content-type') || 'video/mp4';
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < buf.length; i += chunk) {
          bin += String.fromCharCode(...buf.subarray(i, i + chunk));
        }
        return `data:${mime};base64,${btoa(bin)}`;
      } catch {
        return u;
      }
    };

    try {
      let videoUrl = '';
      if (isKling) {
        const toB64 = (s: string) => (s.startsWith('data:') ? (s.split(',')[1] || s) : s);
        const hasVideo = !!task.videoRefUrl;
        if (hasVideo) {
          // 动作跟随：可灵「动作控制」（形象图 image_url + 参考视频 video_url）
          const body: Record<string, unknown> = {
            model_name: task.model === 'kling-v2-6' ? 'kling-v2-6' : 'kling-v3',
            prompt: task.prompt,
            image_url: toB64(await imageToBase64(task.referenceImages[0]?.url ?? '')),
            video_url: await resolveVideoSource(task.videoRefUrl ?? ''),
            keep_original_sound: task.videoKeepSound ? 'yes' : 'no',
            character_orientation: task.videoOrientation || 'image',
            mode: task.videoMode || qualityMode,
          };
          const res = await fetch(`${apiConfig.baseUrl}/v1/videos/motion-control`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${apiConfig.apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.code !== 0 || !data.data?.task_id) {
            throw new Error(data.message || `可灵动作跟随请求失败 HTTP ${res.status}`);
          }
          const remoteId = data.data.task_id;
          for (let i = 0; i < 120; i++) {
            await new Promise(r => setTimeout(r, 5000));
            const { json: qd } = await fetchJsonWithRetry(() => fetch(`${apiConfig.baseUrl}/v1/videos/motion-control/${remoteId}`, {
              headers: { 'Authorization': `Bearer ${apiConfig.apiKey}` },
            }));
            const st = qd.data?.task_status;
            if (st === 'succeed') {
              videoUrl = qd.data?.task_result?.videos?.[0]?.url || '';
              break;
            }
            if (st === 'failed') throw new Error('可灵动作跟随失败：' + (qd.data?.task_status_msg || '未知错误'));
          }
          if (!videoUrl) throw new Error('动作跟随生成超时，请稍后重试');
        } else {
          const hasImage = task.referenceImages.length > 0;
          const endpoint = hasImage
            ? `${apiConfig.baseUrl}/v1/videos/image2video`
            : `${apiConfig.baseUrl}/v1/videos/text2video`;
          const body: Record<string, unknown> = {
            model_name: task.model === 'kling-v2-6' ? 'kling-v2-6' : 'kling-v3',
            prompt: task.prompt,
            negative_prompt: task.negativePrompt || '',
            duration: String(durationSec),
            mode: qualityMode,
            sound: 'off',
          };
          if (hasImage) {
            // 首帧：第 1 张参考图
            body.image = toB64(await imageToBase64(task.referenceImages[0].url));
            // 尾帧：首尾帧上传 endImageUrl 优先，其次第 2 张参考图
            const endFrameUrl = task.endImageUrl || task.referenceImages[1]?.url;
            if (endFrameUrl) {
              body.end_image = toB64(await imageToBase64(endFrameUrl));
            }
          } else {
            body.ratio = ratioKey;
          }
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${apiConfig.apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.code !== 0 || !data.data?.task_id) {
            throw new Error(data.message || `可灵请求失败 HTTP ${res.status}`);
          }
          const remoteId = data.data.task_id;
          for (let i = 0; i < 120; i++) {
            await new Promise(r => setTimeout(r, 5000));
            const { json: qd } = await fetchJsonWithRetry(() => fetch(`${apiConfig.baseUrl}/v1/videos/${remoteId}`, {
              headers: { 'Authorization': `Bearer ${apiConfig.apiKey}` },
            }));
            const st = qd.data?.task_status;
            if (st === 'succeed') {
              videoUrl = qd.data?.task_result?.videos?.[0]?.url || '';
              break;
            }
            if (st === 'failed') throw new Error('可灵生成失败：' + (qd.data?.task_status_msg || '未知错误'));
          }
          if (!videoUrl) throw new Error('视频生成超时，请稍后重试');
        }
      } else {
        // 即梦 Seedance（火山方舟）
        const content: Record<string, unknown>[] = [];
        if (task.referenceImages.length > 0) {
          // 多张参考图全部作为首尾/过渡帧输入，提升运动可控性
          for (const refImg of task.referenceImages) {
            const b = await imageToBase64(refImg.url);
            content.push({ type: 'image', data: b.startsWith('data:') ? (b.split(',')[1] || b) : b });
          }
        }
        // 全能替换/视频编辑：参考视频作为 video 内容类型传入
        if (task.videoRefUrl) {
          content.push({ type: 'video', data: await resolveVideoSource(task.videoRefUrl ?? '') });
        }
        content.push({ type: 'text', text: task.prompt });
        const res = await fetch(`${apiConfig.baseUrl}/api/plan/v3/contents/generations/tasks`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${apiConfig.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'doubao-seedance-2-5-260628',
            content,
            ratio: ratioKey,
            duration: Math.min(Math.max(durationSec, durationLimit.min), durationLimit.max),
            watermark: false,
          }),
        });
        const data = await res.json().catch(() => ({}));
        const remoteId = data.id || data.task_id;
        if (!res.ok || !remoteId) throw new Error(data.error?.message || data.message || `即梦请求失败 HTTP ${res.status}`);
        for (let i = 0; i < 120; i++) {
          await new Promise(r => setTimeout(r, 5000));
          const { json: qd } = await fetchJsonWithRetry(() => fetch(`${apiConfig.baseUrl}/api/plan/v3/contents/generations/tasks/${remoteId}`, {
            headers: { 'Authorization': `Bearer ${apiConfig.apiKey}` },
          }));
          if (qd.status === 'succeeded') {
            videoUrl = qd.content?.video_url || '';
            break;
          }
          if (qd.status === 'failed') throw new Error('即梦生成失败：' + (qd.error?.message || '未知错误'));
        }
        if (!videoUrl) throw new Error('视频生成超时，请稍后重试');
      }

      const newResult: IGenerateResult = {
        id: `res_${Date.now()}`,
        url: videoUrl,
        model: task.model,
        prompt: task.prompt,
        createdAt: Date.now(),
        width: 0,
        height: 0,
        type: 'video',
        duration: durationSec,
      };
      if (apiConfig) markChannelHealthy(apiConfig.id);
      setTasks(prev => prev.map(t => t.id === taskId ? {
        ...t, status: 'completed', completedAt: Date.now(), durationMs: Date.now() - startTime,
        results: [...t.results, newResult].slice(0, 20),
      } : t));
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e);
      // ③ 视频失败 5xx/网络类错误也冷却该渠道
      if (apiConfig && (/\bhttp 5\d\d\b/i.test(msg) || /网络错误|CORS|failed to fetch|超时/.test(msg))) {
        markChannelUnhealthy(apiConfig.id);
      }
      setTasks(prev => prev.map(t => t.id === taskId ? { ...t, status: 'failed', errorMsg: msg, completedAt: Date.now(), durationMs: Date.now() - startTime } : t));
    } finally {
      generatingTaskIdsRef.current.delete(taskId);
    }
  }, [tasksRef, apiConfigs, updateTask, setTasks, generatingTaskIdsRef, markChannelHealthy, markChannelUnhealthy]);

  const verifyApiConfig = useCallback(async (id: string): Promise<boolean> => {
    const config = apiConfigs.find(c => c.id === id);
    if (!config || !config.baseUrl || !config.apiKey) {
      updateApiConfig(id, { status: 'error', errorMsg: '请填写接口地址和密钥' });
      return false;
    }

    const isSecondary = config.isSecondary || id === 'api-custom-2';
    const apiNumMatch = /^api-custom-(\d+)$/.exec(id);
    const apiNum = apiNumMatch ? apiNumMatch[1] : '2';
    const suffix = isSecondary ? ` · API ${apiNum}` : '';
    const sourceLabel = isSecondary ? `自定义兼容接口 · API ${apiNum}` : config.label;

    // 视频 API（可灵 / 即梦）：轻量连通性验证
    if (config.type === 'kling' || config.type === 'seedance') {
      try {
        const testUrl = config.type === 'kling'
          ? `${config.baseUrl}/v1/videos`
          : `${config.baseUrl}/api/plan/v3/contents/generations/tasks?page_num=1&page_size=1`;
        const res = await fetch(testUrl, {
          headers: { 'Authorization': `Bearer ${config.apiKey}` },
          signal: AbortSignal.timeout(15000),
        });
        if (res.status === 401 || res.status === 403) {
          updateApiConfig(id, { status: 'error', errorMsg: '鉴权失败：API 密钥无效或已过期' });
          return false;
        }
        updateApiConfig(id, { status: 'verified', verifiedAt: Date.now(), errorMsg: undefined });
        return true;
      } catch {
        updateApiConfig(id, { status: 'error', errorMsg: '无法连接视频 API，请检查接口地址与网络' });
        return false;
      }
    }

    try {
      // 尝试真实请求 API 拉取模型
      const { models: fetchedModels, warnings } = await fetchModelsFromApi(config.baseUrl, config.apiKey);

      if (fetchedModels.length === 0) {
        throw new Error('API 未返回任何模型，请检查接口地址和密钥');
      }

      // 给模型加上 apiConfigId 和后缀，默认 isActive=false（需用户在模型库勾选确认）
      const modelsFromApi: IModel[] = fetchedModels.map((m) => {
        const presetKey = matchModelPresetKey(m.id) || matchModelPresetKey(m.name);
        return {
          ...m,
          id: `${id}_${m.id}`,
          name: m.name + suffix,
          apiSource: sourceLabel,
          apiType: config.type,
          apiConfigId: id,
          isActive: false,
          isCustom: true,
          resolutions: presetKey ? (MODEL_RESOLUTIONS[presetKey] ?? []) : (MODEL_RESOLUTIONS['flux-1.1-pro'] ?? []),
          qualities: presetKey ? (MODEL_QUALITIES[presetKey] ?? []) : (MODEL_QUALITIES['flux-1.1-pro'] ?? []),
        };
      });

      logger.info(`从 API 加载到 ${modelsFromApi.length} 个模型`);
      if (warnings.length > 0) {
        warnings.forEach((w) => logger.warn('模型加载警告:', w));
      }

      // 合并到 customLoadedModels
      setCustomLoadedModels((prev) => {
        const others = prev.filter((m) => m.apiConfigId !== id);
        return [...others, ...modelsFromApi];
      });

      updateApiConfig(id, { status: 'verified', verifiedAt: Date.now(), errorMsg: undefined });
      return true;
    } catch (e) {
      const errorMsg = String(e instanceof Error ? e.message : e);
      logger.error('API 验证失败:', errorMsg);
      updateApiConfig(id, { status: 'error', errorMsg });
      return false;
    }
  }, [apiConfigs, updateApiConfig, fetchModelsFromApi]);

  // 手动添加自定义模型
  const addCustomModel = useCallback((apiId: string, modelId: string, modelName?: string) => {
    const config = apiConfigs.find(c => c.id === apiId);
    if (!config) return;
    const isSecondary = config.isSecondary || apiId === 'api-custom-2';
    const apiNumMatch = /^api-custom-(\d+)$/.exec(apiId);
    const apiNum = apiNumMatch ? apiNumMatch[1] : '2';
    const suffix = isSecondary ? ` · API ${apiNum}` : '';
    const sourceLabel = isSecondary ? `自定义兼容接口 · API ${apiNum}` : config.label;
    const displayName = (modelName || modelId) + suffix;
    const fullId = `${apiId}_${modelId}`;

    setCustomLoadedModels(prev => {
      if (prev.some(m => m.id === fullId)) return prev;
      const presetKey = matchModelPresetKey(modelId) || matchModelPresetKey(displayName);
      const newModel: IModel = {
        id: fullId,
        name: displayName,
        apiSource: sourceLabel,
        apiType: config.type,
        resolutions: presetKey ? (MODEL_RESOLUTIONS[presetKey] ?? []) : (MODEL_RESOLUTIONS['flux-1.1-pro'] ?? []),
        qualities: presetKey ? (MODEL_QUALITIES[presetKey] ?? []) : (MODEL_QUALITIES['flux-1.1-pro'] ?? []),
        isActive: false,
        isCustom: true,
        apiConfigId: apiId,
      };
      return [...prev, newModel];
    });
  }, [apiConfigs]);

  // ---- Presets ----
  const applyPreset = useCallback((presetId: string): Partial<ITask> | null => {
    const preset = presets.find(p => p.id === presetId);
    if (!preset) return null;
    return {
      model: preset.model,
      modelLabel: MOCK_MODELS.find(m => m.id === preset.model)?.name || preset.model,
      ratio: preset.ratio,
      quality: preset.quality,
      imageCount: preset.imageCount,
      prompt: preset.prompt,
      negativePrompt: preset.negativePrompt,
    };
  }, [presets]);

  const savePreset = useCallback((name: string, params: Partial<ITask> & { prompt: string; negativePrompt?: string }) => {
    const newPreset: IPreset = {
      id: `preset_${Date.now()}`,
      name,
      model: params.model || 'gpt-image-2',
    ratio: params.ratio || '1K · 1:1 正方形 · 1024×1024',
    quality: params.quality || 'High（模型原生高质量 · PNG 无损）',
      imageCount: params.imageCount || 4,
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      isSystem: false,
    };
    setPresets(prev => [...prev, newPreset]);
  }, []);

  const duplicatePreset = useCallback((presetId: string) => {
    const preset = presets.find(p => p.id === presetId);
    if (!preset) return;
    const newPreset: IPreset = {
      ...preset,
      id: `preset_${Date.now()}`,
      name: `${preset.name} 副本`,
      isSystem: false,
    };
    setPresets(prev => [...prev, newPreset]);
  }, [presets]);

  // ---- Text Optimize Config ----
  const updateTextOptimizeConfig = useCallback((updates: Partial<ITextOptimizeConfig>) => {
    setTextOptimizeConfig(prev => ({ ...prev, ...updates }));
  }, []);

  const addTextOptimizeModel = useCallback((modelName: string) => {
    const name = modelName.trim();
    if (!name) return;
    setTextOptimizeConfig(prev => {
      if (prev.customModels.includes(name)) return prev;
      return { ...prev, customModels: [...prev.customModels, name] };
    });
  }, []);

  const removeTextOptimizeModel = useCallback((modelName: string) => {
    setTextOptimizeConfig(prev => ({
      ...prev,
      customModels: prev.customModels.filter(m => m !== modelName),
      // 如果删除的是当前选中模型，回退到默认
      model: prev.model === modelName ? DEFAULT_TEXT_OPTIMIZE_CONFIG.model : prev.model,
    }));
  }, []);

  const loadTextOptimizeModels = useCallback(async (): Promise<boolean> => {
    const { baseUrl, apiKey } = textOptimizeConfig;
    if (!baseUrl || !apiKey) {
      toast.error('请先填写接口地址和密钥');
      return false;
    }

    try {
      const normalizedBase = baseUrl.replace(/\/+$/, '');
      const hasV1Suffix = /\/v1$/.test(normalizedBase);
      const endpoints: string[] = [];
      if (hasV1Suffix) {
        endpoints.push(`${normalizedBase}/models`);
        endpoints.push(`${normalizedBase.replace(/\/v1$/, '')}/v1/models`);
      } else {
        endpoints.push(`${normalizedBase}/v1/models`);
        endpoints.push(`${normalizedBase}/models`);
      }

      let models: string[] = [];
      let lastError = '';

      for (const endpoint of endpoints) {
        try {
          const res = await fetch(endpoint, {
            method: 'GET',
            headers: {
              'Authorization': `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
          });
          if (!res.ok) {
            lastError = `HTTP ${res.status}: ${res.statusText}`;
            continue;
          }
          const data = await res.json();
          // 兼容 OpenAI 格式 { data: [{ id, ... }] } 和直接数组
          const raw = Array.isArray(data) ? data : (data.data || data.models || []);
          const names = raw.map((m: any) => String(m.id || m.name || m.model || '')).filter(Boolean) as string[];
          if (names.length > 0) {
            models = [...new Set(names)].sort();
            break;
          }
          lastError = '响应中未找到模型';
        } catch (e) {
          lastError = String(e);
        }
      }

      if (models.length === 0) {
        throw new Error(lastError || '未获取到任何模型');
      }

      setTextOptimizeConfig(prev => ({ ...prev, loadedModels: models }));
      toast.success(`成功加载 ${models.length} 个模型`);
      return true;
    } catch (e) {
      const errorMsg = String(e instanceof Error ? e.message : e);
      logger.error('加载文本模型失败:', errorMsg);
      toast.error(`加载失败：${errorMsg}`);
      return false;
    }
  }, [textOptimizeConfig]);

  const value = useMemo<AppContextType>(() => ({
    projects,
    currentProjectId,
    currentProject,
    setCurrentProjectId,
    addProject,
    renameProject,
    deleteProject,
    duplicateProject,
    toggleShareProject,
    presets,
    projectTasks, tasks, taskStats, addTask, removeTask, updateTask, applyParamsToAll,
    generateTask, batchGenerate, activeModels, allModels, setActiveModels, addCustomModel,
    getResolutionsForModel, getQualitiesForModel, getBackgroundsForModel,
    selectedTaskId,
    setSelectedTaskId,
    newTaskParams,
    setNewTaskParams,
    markResultDownloaded,
    apiConfigs,
    updateApiConfig,
    verifyApiConfig,
    applyPreset,
    savePreset,
    duplicatePreset,
    textOptimizeConfig,
    updateTextOptimizeConfig,
    addTextOptimizeModel,
    removeTextOptimizeModel,
    loadTextOptimizeModels,
    generateVideoTask,
    applyFeature,
    remoteSync,
    exportConfigBundle,
    importConfigBundle,
  }), [
    projects, currentProjectId, currentProject, setCurrentProjectId,
    addProject, renameProject, deleteProject, duplicateProject, toggleShareProject,
    projectTasks, taskStats, addTask, removeTask, updateTask, applyParamsToAll, generateTask,
    batchGenerate, activeModels, allModels, setActiveModels, addCustomModel, getResolutionsForModel, getQualitiesForModel, getBackgroundsForModel,
     selectedTaskId, setSelectedTaskId, newTaskParams, setNewTaskParams, markResultDownloaded,
    apiConfigs, updateApiConfig, verifyApiConfig,
    presets, applyPreset, savePreset, duplicatePreset,
    textOptimizeConfig, updateTextOptimizeConfig, addTextOptimizeModel, removeTextOptimizeModel,
    remoteSync,
    exportConfigBundle, importConfigBundle,
  ]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
