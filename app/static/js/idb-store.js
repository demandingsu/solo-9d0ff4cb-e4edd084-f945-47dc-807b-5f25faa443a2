// 本机持久化：已确认并保存成功的段落写入 IndexedDB。
// 服务器不参与音频存储；刷新页面后只能从这里恢复。

const DB_NAME = 'oral-interview-recorder';
const DB_VERSION = 1;
const STORE_SEGMENTS = 'segments';

// 测试接缝：仅在自测时由页面调试句柄显式武装，模拟“保存失败”。
// 默认永远关闭，不影响真实使用。
let faultArmed = false;

export const storageFault = {
  arm(value = true) {
    faultArmed = value;
  },
  isArmed() {
    return faultArmed;
  },
};

export function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前浏览器不支持 IndexedDB，无法在本机保存段落'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_SEGMENTS)) {
        const store = db.createObjectStore(STORE_SEGMENTS, { keyPath: 'id' });
        store.createIndex('seq', 'seq', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB 打开失败'));
    request.onblocked = () => reject(new Error('IndexedDB 被其他标签页占用，请关闭后重试'));
  });
}

function runTransaction(db, mode, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SEGMENTS, mode);
    const store = tx.objectStore(STORE_SEGMENTS);
    let result;
    try {
      result = action(store);
    } catch (err) {
      tx.abort();
      reject(err);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务被中止'));
  });
}

/** 保存（新增或覆盖）一个段落记录；record.wav 为 WAV Blob。 */
export async function putSegment(record) {
  if (faultArmed) {
    // 模拟配额/写入失败：事务不会真正发生，调用方应进入“保存失败”态并允许重试
    throw new DOMException('已注入的保存故障（自测）', 'AbortError');
  }
  const db = await openDatabase();
  try {
    await runTransaction(db, 'readwrite', (store) => store.put(record));
  } finally {
    db.close();
  }
  return record;
}

/** 读取全部已保存段落（按 seq 排序由调用方处理）。 */
export async function getAllSegments() {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_SEGMENTS, 'readonly');
      const request = tx.objectStore(STORE_SEGMENTS).getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error || new Error('读取段落失败'));
      tx.onerror = () => reject(tx.error || new Error('IndexedDB 事务失败'));
    });
  } finally {
    db.close();
  }
}

/** 删除一条已保存段落（当前业务仅在弃用失败卡片时使用，失败卡片本就未入库）。 */
export async function deleteSegment(id) {
  const db = await openDatabase();
  try {
    await runTransaction(db, 'readwrite', (store) => store.delete(id));
  } finally {
    db.close();
  }
}

/** 把 IndexedDB / 配额错误翻译为给访员看的中文说明。 */
export function describeStorageError(err) {
  const name = err?.name || '';
  const message = err?.message || String(err);
  if (name === 'QuotaExceededError' || /quota|配额/i.test(message)) {
    return '本机浏览器存储空间不足，段落未能保存。请在当前页重试，或弃用该段后继续录制。';
  }
  if (name === 'SecurityError' || /private|隐私|incognito/i.test(message)) {
    return '浏览器隐私/安全模式禁止写入本机存储，段落未能保存。请用普通窗口打开本页后重试。';
  }
  if (/注入的保存故障/.test(message)) {
    return '保存失败（自测故障注入）：可点击“重试保存”恢复。';
  }
  return `保存失败：${message}。可在当前页重试或弃用该段。`;
}
