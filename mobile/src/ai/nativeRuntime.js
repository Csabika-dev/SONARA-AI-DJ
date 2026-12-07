// The phone side of the on-device planner's `runtime` (see localPlanner.js): llama.rn for the model, the
// expo-file-system File/Directory/DownloadTask API for the download. Loaded lazily by localPlanner.js, so the
// Node tests never import React Native code; any import failure (no native module, e.g. a 32-bit phone: llama.rn
// ships arm64-v8a only) makes the planner report 'unsupported'.
import { Platform } from 'react-native';
import { Directory, DownloadTask, File, Paths } from 'expo-file-system';
import { BuildInfo, getBackendDevicesInfo, initLlama } from 'llama.rn';

const MODEL_DIR = 'sonara-ai/';

export function createNativeRuntime() {
  if (typeof initLlama !== 'function' || typeof getBackendDevicesInfo !== 'function') throw new Error('llama.rn missing');
  const docDir = Paths.document.uri.endsWith('/') ? Paths.document.uri : `${Paths.document.uri}/`;

  return {
    version: `${BuildInfo?.number ?? ''}-${BuildInfo?.commit ?? ''}`,

    async backendDevices() {
      try {
        const list = await getBackendDevicesInfo();
        return Array.isArray(list) ? list : [];
      } catch {
        return [];
      }
    },

    freeDiskBytes() {
      const n = Number(Paths.availableDiskSpace);
      return Number.isFinite(n) && n > 0 ? n : null;
    },

    modelDir: () => `${docDir}${MODEL_DIR}`,

    async ensureDir(uri) {
      const d = new Directory(uri);
      if (!d.exists) d.create({ intermediates: true, idempotent: true });
    },

    fileSize(uri) {
      const f = new File(uri);
      return f.exists ? f.size : 0;
    },

    async deleteFile(uri) {
      const f = new File(uri);
      if (f.exists) f.delete();
    },

    async moveFile(from, to) {
      await new File(from).move(new File(to));
    },

    sha256: (uri) => new File(uri).digest('SHA-256'),

    /**
     * Downloads url into `to`, continuing at `offset` bytes. On Android the resume point is the partial file's
     * length (expo-file-system sends "Range: bytes=offset-" and appends; a server that ignores Range restarts the
     * file from 0), so a download survives the app being closed. Resolves when complete, rejects on failure or
     * with an AbortError when `signal` fires (the partial file stays for the next try).
     */
    async download({ url, to, offset = 0, onBytes, signal }) {
      const dest = new File(to);
      const options = {
        signal,
        sessionType: 'foreground',
        onProgress: ({ bytesWritten }) => onBytes?.(bytesWritten),
      };
      const task = offset > 0 && Platform.OS === 'android'
        ? DownloadTask.fromSavable({ url, fileUri: dest.uri, isDirectory: false, resumeData: String(offset) }, options)
        : new DownloadTask(url, dest, options);
      const file = offset > 0 && Platform.OS === 'android' ? await task.resumeAsync() : await task.downloadAsync();
      if (!file) throw Object.assign(new Error('Download paused'), { name: 'AbortError' });
      return file.uri;
    },

    initContext: (params) => initLlama(params),
  };
}
