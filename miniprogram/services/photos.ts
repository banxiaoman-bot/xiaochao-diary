import { createId } from '../utils/domain';

export function photoExtension(path: string): string {
  return /\.(jpe?g|png|gif|webp|bmp|heic|heif|avif)(?:[?#]|$)/i.exec(path)?.[1].toLowerCase() || 'jpg';
}

function keepManagedFile(source: string, folder: string, prefix: string, extension = photoExtension(source)): string {
  const fs = wx.getFileSystemManager();
  const directory = `${wx.env.USER_DATA_PATH}/${folder}`;
  try {
    fs.accessSync(directory);
  } catch {
    fs.mkdirSync(directory, true);
  }
  const path = `${directory}/${createId(prefix)}.${extension}`;
  fs.copyFileSync(source, path);
  return path;
}

export function keepPhoto(source: string, extension = photoExtension(source)): string {
  return keepManagedFile(source, 'diary-photos', 'photo', extension);
}

export function keepAvatar(source: string, extension = photoExtension(source)): string {
  return keepManagedFile(source, 'profile-avatar', 'avatar', extension);
}

export function isManagedPhoto(path: string): boolean {
  const root = wx.env?.USER_DATA_PATH;
  return Boolean(path && root && path.startsWith(`${root}/diary-photos/`));
}

export function isManagedAvatar(path: string): boolean {
  const root = wx.env?.USER_DATA_PATH;
  return Boolean(path && root && path.startsWith(`${root}/profile-avatar/`));
}

export function discardPhoto(path: string): void {
  try {
    wx.getFileSystemManager().unlinkSync(path);
  } catch {
    // A partially copied file may never have been created.
  }
}
