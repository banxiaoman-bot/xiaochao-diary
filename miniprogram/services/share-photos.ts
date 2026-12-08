import { createId } from '../utils/domain';
import { discardPhoto } from './photos';

// Keep the images and the longest supported diary inside one cloud request and response.
const photoBudget = 580000;
const encodings = [
  { edge: 1440, quality: 0.82 }, { edge: 1080, quality: 0.7 },
  { edge: 800, quality: 0.58 }, { edge: 560, quality: 0.48 }, { edge: 360, quality: 0.4 }
];

export async function encodeSharePhotos(canvas: WechatMiniprogram.Canvas, paths: string[]): Promise<string[]> {
  if (!paths.length || paths.length > 9) throw new Error('请分享 1 到 9 张照片。');
  const encoded: string[] = [];
  let remaining = photoBudget;
  for (const path of paths) {
    try {
      const image = canvas.createImage();
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('无法打开照片'));
        image.src = path;
      });
      if (!image.width || !image.height) throw new Error('无法获取照片尺寸');
      const budget = Math.floor(remaining / (paths.length - encoded.length));
      const data = await renderPhoto(canvas, image, budget);
      if (!data) throw new Error('压缩后照片仍过大');
      remaining -= data.length;
      encoded.push(data);
    } catch {
      throw new Error(`第 ${encoded.length + 1} 张照片暂时无法处理，可以检查原图后重试。`);
    }
  }
  return encoded;
}

async function renderPhoto(canvas: WechatMiniprogram.Canvas, image: WechatMiniprogram.Image, budget: number) {
  const fs = wx.getFileSystemManager();
  for (const { edge, quality } of encodings) {
    const scale = Math.min(1, edge / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    const path = await new Promise<string>((resolve, reject) => wx.canvasToTempFilePath({
      canvas, width, height, destWidth: width, destHeight: height, fileType: 'jpg', quality,
      success: result => resolve(result.tempFilePath), fail: reject
    }));
    try {
      const data = fs.readFileSync(path, 'base64');
      if (typeof data === 'string' && data.startsWith('/9j/') && data.length <= budget) return data;
    } finally {
      discardPhoto(path);
    }
  }
}

let ready = false;

export function localSharePhotos(photos: string[]): string[] {
  if (!photos.length) return [];
  const fs = wx.getFileSystemManager();
  const directory = `${wx.env.USER_DATA_PATH}/shared-diary-cache`;
  if (!ready) {
    try { fs.accessSync(directory); }
    catch { fs.mkdirSync(directory, true); }
    for (const name of fs.readdirSync(directory)) discardPhoto(`${directory}/${name}`);
    ready = true;
  }
  const paths: string[] = [];
  try {
    for (const data of photos) {
      const path = `${directory}/${createId('image')}.jpg`;
      paths.push(path);
      fs.writeFileSync(path, data, 'base64');
    }
    return paths;
  } catch (error) {
    paths.forEach(discardPhoto);
    throw error;
  }
}
