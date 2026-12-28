#!/bin/sh
# FC-AI 生图工作台 · NAS 一键部署（绿联 UGOS Pro / 192.168.1.211）
# 用法：把 FC-AI-site.zip 传到 NAS 的 /volume1/ 下，然后执行：
#   sudo sh /volume1/fc-deploy.sh
# 可选：同时把 config-server.zip 也传到 /volume1/，会顺带部署 25081 配置服务。
# 站点必须「烤进镜像」，直接挂载目录会因 UGOS ACL 报 403（详见部署说明.md）。
set -eu
VER=${VER:-1.2}
ZIP=${ZIP:-/volume1/FC-AI-site.zip}
CSZIP=${CSZIP:-/volume1/config-server.zip}
WORK=${WORK:-/volume1/docker/fc-ai}

die() { echo "❌ $*"; exit 1; }
extract() {  # extract <zip> <dest>
  if command -v unzip >/dev/null 2>&1; then
    unzip -oq "$1" -d "$2"
  else
    python3 -m zipfile -e "$1" "$2"
  fi
}

[ -f "$ZIP" ] || die "找不到 $ZIP，请先上传 FC-AI-site.zip 到 /volume1/"

echo "① 解压站点包"
rm -rf /volume1/FC-AI.new
mkdir -p /volume1/FC-AI.new
extract "$ZIP" /volume1/FC-AI.new
[ -f /volume1/FC-AI.new/index.html ] || die "包里没有 index.html，检查 zip 是否为站点包"

echo "② 替换 /volume1/FC-AI"
rm -rf /volume1/FC-AI
mv /volume1/FC-AI.new /volume1/FC-AI

echo "③ 拷进镜像构建目录"
rm -rf "$WORK/site"
mkdir -p "$WORK/site" "$WORK/conf"
cp -a /volume1/FC-AI/. "$WORK/site/"
cp -a /volume1/conf/default.conf "$WORK/conf/default.conf"
printf 'FROM nginx:latest\nCOPY site/ /usr/share/nginx/html/FC-AI/\nCOPY conf/default.conf /etc/nginx/conf.d/default.conf\nRUN chmod -R a+rX /usr/share/nginx/html /etc/nginx/conf.d\n' > "$WORK/Dockerfile"

echo "④ 构建镜像 fc-ai-site:$VER"
docker build -t "fc-ai-site:$VER" "$WORK"

echo "⑤ 重启站点容器（25080）"
docker rm -f fc-ai-workbench 2>/dev/null || true
docker run -d --name fc-ai-workbench --restart unless-stopped -p 25080:80 "fc-ai-site:$VER"

echo "⑥ 部署 NAS 配置服务（25081，需要 /volume1/config-server.zip）"
if [ -f "$CSZIP" ]; then
  rm -rf "$WORK/config-server"
  mkdir -p "$WORK/config-server"
  extract "$CSZIP" "$WORK/config-server"
  SRCDIR="$WORK/config-server"
  [ -f "$SRCDIR/server.mjs" ] || SRCDIR="$WORK/config-server/config-server"
  [ -f "$SRCDIR/server.mjs" ] || die "config-server.zip 里没有 server.mjs"
  docker build -t fc-ai-config:1.0 "$SRCDIR"
  docker rm -f fc-ai-config 2>/dev/null || true
  docker run -d --name fc-ai-config --restart unless-stopped -p 25081:8080 -v fc-ai-config-data:/data fc-ai-config:1.0
  sleep 2
  echo -n "配置服务 /health: "
  curl -s http://127.0.0.1:25081/health || echo "(未响应，稍后手动 curl 一次)"
  echo
else
  echo "⏭ 跳过：$CSZIP 不存在（只部署站点也能用，导入导出不依赖它）"
fi

echo "⑦ 自检"
curl -sI http://127.0.0.1:25080/FC-AI/ | head -3
echo "✅ 完成：浏览器强刷（Ctrl+Shift+R）打开 http://192.168.1.211:25080/FC-AI/"
