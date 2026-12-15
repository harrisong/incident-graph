import type { BrowserReport } from './types';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('incident-graph-browser', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('reports', { keyPath: 'run_id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveReport(report: BrowserReport): Promise<void> {
  const db = await open();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('reports', 'readwrite');
      tx.objectStore('reports').put(report);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export async function loadReports(): Promise<BrowserReport[]> {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction('reports').objectStore('reports').getAll();
      request.onsuccess = () => resolve((request.result as BrowserReport[]).sort((a, b) => b.created_at.localeCompare(a.created_at)));
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}
