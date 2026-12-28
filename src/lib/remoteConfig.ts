/**
 * NAS 配置同步客户端
 *
 * 目的：把 API 配置（baseUrl / apiKey / 已验证模型 / 提示词优化 API / 云端换色 API）
 * 存到 NAS 上的一份 JSON 里，换电脑或清空浏览器后打开工作台会自动拉回来。
 *
 * 服务端：deploy/nas/config-server/server.js（Node，零依赖，默认端口 25081）
 * 部署后地址形如 http://<NAS_IP>:25081
 *
 * 为什么不用同源 /api 反代：站点是烤进 nginx 镜像的，改一次配置就要重建镜像；
 * 单独的 25081 端口 + CORS 只需要起一个容器，升级前端不影响同步服务。
 */
import type { IApiConfig, IModel, IPreset, ITextOptimizeConfig } from '@/data/models';
import type { CloudRecolorConfig } from '@/lib/cloudRecolor';

export interface RemoteConfigPayload {
  version: 1;
  updatedAt: string;
  apiConfigs?: IApiConfig[];
  customLoadedModels?: IModel[];
  activeModels?: IModel[];
  textOptimizeConfig?: ITextOptimizeConfig;
  cloudRecolorConfigs?: CloudRecolorConfig[];
}

/** 导入 / 导出用的完整配置包（比同步包多带参数预设） */
export interface ConfigBundle extends RemoteConfigPayload {
  app: 'fc-ai-image-workbench';
  exportedAt: string;
  pageVersion?: string;
  presets?: IPreset[];
  /** TaskTable 内的自定义预设（fc_ai_custom_presets_v1） */
  customPresets?: unknown[];
  /** TaskTable 内的预设收藏（fc_ai_preset_favorites_v1） */
  presetFavorites?: unknown[];
}

export const CONFIG_BUNDLE_APP_ID = 'fc-ai-image-workbench';

/** 默认端口，与 NAS 上 fc-ai-config 容器的 -p 25081:8080 对应 */
const DEFAULT_PORT = 25081;

export type RemoteSyncState = 'disabled' | 'idle' | 'pulling' | 'syncing' | 'ok' | 'error';

/**
 * 解析同步服务地址：
 * - 优先读 VITE_CONFIG_API_URL（构建期注入，可指向任意地址）
 * - 生产构建默认取当前访问主机的 25081 端口（NAS 直连）
 * - dev（localhost）默认关闭，避免本地开发时不断请求 NAS 失败刷日志
 */
export function getRemoteConfigBaseUrl(): string {
  const envUrl = (import.meta.env.VITE_CONFIG_API_URL as string | undefined) || '';
  if (envUrl) return envUrl.replace(/\/+$/, '');
  if (import.meta.env.DEV) return '';
  if (typeof window === 'undefined') return '';
  const { protocol, hostname } = window.location;
  if (!hostname || protocol === 'file:') return '';
  return `${protocol}//${hostname}:${DEFAULT_PORT}`;
}

export function isRemoteConfigEnabled(): boolean {
  return !!getRemoteConfigBaseUrl();
}

async function request(path: string, init: RequestInit | undefined, timeoutMs: number): Promise<Response> {
  const base = getRemoteConfigBaseUrl();
  if (!base) throw new Error('未启用 NAS 同步');
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${base}${path}`, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
    });
  } catch (e) {
    throw new Error(e instanceof DOMException && e.name === 'AbortError' ? '连接 NAS 超时' : '连接不上 NAS 同步服务');
  } finally {
    window.clearTimeout(timer);
  }
}

/** 拉取 NAS 上的配置；文件不存在时返回 null（不视为错误） */
export async function pullRemoteConfig(): Promise<RemoteConfigPayload | null> {
  const res = await request('/config', undefined, 4000);
  if (!res.ok) throw new Error(`读取失败 HTTP ${res.status}`);
  const json = (await res.json()) as RemoteConfigPayload | null;
  if (!json || typeof json !== 'object') return null;
  return json;
}

/** 把配置写回 NAS */
export async function pushRemoteConfig(payload: RemoteConfigPayload): Promise<void> {
  const res = await request(
    '/config',
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    10000,
  );
  if (!res.ok) throw new Error(`保存失败 HTTP ${res.status}`);
}

/** 远端快照里是否有真正可用的配置（避免用空数据覆盖本机） */
export function remoteHasMeaningfulData(cfg: RemoteConfigPayload | null): boolean {
  if (!cfg) return false;
  const hasApi = Array.isArray(cfg.apiConfigs)
    && cfg.apiConfigs.some((c) => c && (c.apiKey || (c.baseUrl && c.baseUrl.trim() !== '')));
  const hasModels = Array.isArray(cfg.customLoadedModels) && cfg.customLoadedModels.length > 0;
  const hasText = !!cfg.textOptimizeConfig
    && ((cfg.textOptimizeConfig.baseUrl && cfg.textOptimizeConfig.baseUrl.trim() !== '')
      || (cfg.textOptimizeConfig.apiKey && cfg.textOptimizeConfig.apiKey.trim() !== ''));
  const hasCloud = Array.isArray(cfg.cloudRecolorConfigs) && cfg.cloudRecolorConfigs.length > 0;
  return hasApi || hasModels || hasText || hasCloud;
}
