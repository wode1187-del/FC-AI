/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** NAS 配置同步服务地址；留空则生产构建自动指向当前主机的 25081 端口 */
  readonly VITE_CONFIG_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
