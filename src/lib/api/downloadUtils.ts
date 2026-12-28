/**
 * 图片下载工具
 * 目标：保留生成时的真实格式（png / jpeg / webp / gif / svg / avif），
 * 不再把所有结果统一重编码成 jpg，避免 2.6 的 output_format 选择失效。
 */

const KNOWN_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'avif', 'bmp'];

/** 从 MIME / dataURL 前缀 / URL 后缀推断扩展名（用于给文件起正确后缀） */
export function extFromMime(mime: string | undefined, url: string): string {
  const m = (mime || '').toLowerCase();
  if (m.includes('svg')) return 'svg';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('png')) return 'png';
  if (m.includes('avif')) return 'avif';
  if (m.includes('bmp')) return 'bmp';

  const dm = url.match(/^data:image\/([a-zA-Z0-9.+-]+)[;,]/);
  if (dm) {
    const t = dm[1].toLowerCase();
    if (t === 'svg+xml') return 'svg';
    if (t === 'jpeg') return 'jpg';
    return t;
  }

  const um = url.split('?')[0].match(/\.([a-zA-Z0-9]{2,5})$/);
  if (um) {
    const t = um[1].toLowerCase();
    if (KNOWN_EXTS.includes(t)) return t === 'jpeg' ? 'jpg' : t;
  }
  return 'png';
}

/** 原样下载（不重编码，webp/gif/svg 等保持原始字节与动画），返回实际扩展名 */
export async function downloadOriginalImage(url: string, baseName: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const blob = await res.blob();
  const ext = extFromMime(blob.type, url);
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = `${baseName}.${ext}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
  return ext;
}

/** 真实转码为 jpg / png（gif 只会取首帧，svg 需带尺寸），用于“批量下载 JPG/PNG” */
export async function convertImageBlob(blob: Blob, format: 'jpg' | 'png'): Promise<Blob> {
  const objUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const im = new window.Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('图片加载失败'));
      im.src = objUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 1;
    canvas.height = img.naturalHeight || 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 不可用');
    if (format === 'jpg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(img, 0, 0);
    const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), mime, 0.95));
    if (!out) throw new Error('转码失败');
    return out;
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}
