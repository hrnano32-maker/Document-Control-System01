import { getMessaging, getToken, isSupported, onMessage } from 'firebase/messaging';
import { httpsCallable } from 'firebase/functions';
import { firebaseApp, firebaseFunctions } from '../lib/firebase';
import type { CurrentUserSession } from '../types';

export interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

let installPrompt: InstallPromptEvent | null = null;
const installListeners = new Set<(available: boolean) => void>();
let serviceWorkerPromise: Promise<ServiceWorkerRegistration> | null = null;

export const initializePwa = () => {
  if (!('serviceWorker' in navigator)) return;
  const serviceWorkerUrl = new URL('firebase-messaging-sw.js', document.baseURI);
  const serviceWorkerScope = new URL('./', serviceWorkerUrl).pathname;
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data?.type !== 'DCS_OPEN_NOTIFICATION' || typeof event.data.url !== 'string') return;
    let target: URL;
    try { target = new URL(event.data.url, document.baseURI); } catch { return; }
    if (target.origin !== window.location.origin || !target.pathname.startsWith(serviceWorkerScope)) return;
    // Never replace an unsent DAR when the user clicks an operating-system notification.
    if (document.getElementById('dar-create-modal-backdrop')) {
      window.dispatchEvent(new Event('dcs:dar-notification'));
      return;
    }
    if (target.searchParams.get('view') === 'dar') {
      window.dispatchEvent(new CustomEvent('dcs:open-dar', { detail: target.searchParams.get('darId') }));
      return;
    }
    window.location.assign(target.href);
  });
  serviceWorkerPromise = navigator.serviceWorker.register(serviceWorkerUrl.pathname, { scope: serviceWorkerScope });
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event as InstallPromptEvent;
    installListeners.forEach(listener => listener(true));
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    installListeners.forEach(listener => listener(false));
  });
};

export const subscribeInstallAvailability = (listener: (available: boolean) => void) => {
  installListeners.add(listener);
  listener(Boolean(installPrompt));
  return () => installListeners.delete(listener);
};

export const requestAppInstall = async () => {
  if (!installPrompt) return false;
  await installPrompt.prompt();
  const choice = await installPrompt.userChoice;
  if (choice.outcome === 'accepted') installPrompt = null;
  return choice.outcome === 'accepted';
};

const registerDevice = httpsCallable(firebaseFunctions, 'registerNotificationDevice');

export const enableDepartmentNotifications = async (user: CurrentUserSession) => {
  if (!(await isSupported())) throw new Error('เบราว์เซอร์นี้ไม่รองรับการแจ้งเตือนเว็บแอป');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('ยังไม่ได้อนุญาตการแจ้งเตือน กรุณาเปิดสิทธิ์แจ้งเตือนในเบราว์เซอร์');
  const registration = serviceWorkerPromise
    ? await serviceWorkerPromise
    : await navigator.serviceWorker.register(new URL('firebase-messaging-sw.js', document.baseURI).pathname);
  const messaging = getMessaging(firebaseApp);
  const token = await getToken(messaging, { serviceWorkerRegistration: registration });
  if (!token) throw new Error('อุปกรณ์นี้ยังไม่สามารถสร้างรหัสรับการแจ้งเตือนได้');
  await registerDevice({ token, department: user.currentDept, platform: navigator.userAgent });
  localStorage.setItem('dcs_notifications_enabled', 'true');
  return token;
};

export const listenForForegroundNotifications = async (onNotification: (title: string, body: string) => void) => {
  if (!(await isSupported())) return () => undefined;
  return onMessage(getMessaging(firebaseApp), payload => {
    onNotification(payload.notification?.title || 'มีเอกสารแจกจ่ายใหม่', payload.notification?.body || 'กรุณาตรวจสอบรายการเอกสารรอรับ');
  });
};

export const isStandaloneApp = () => window.matchMedia('(display-mode: standalone)').matches
  || Boolean((navigator as Navigator & { standalone?: boolean }).standalone);

export const isIosDevice = () => /iphone|ipad|ipod/i.test(navigator.userAgent);

// The live DAR subscription is the source of truth. Never request permission
// in response to a snapshot, or let a desktop failure interrupt the inbox.
export async function notifyBackgroundDar(darId: string, count: number) {
  if (document.visibilityState !== 'hidden' || typeof Notification === 'undefined'
      || Notification.permission !== 'granted' || !serviceWorkerPromise) return;
  try {
    const registration = await serviceWorkerPromise;
    if (!registration.active || document.visibilityState !== 'hidden') return;
    const target = new URL('./', document.baseURI);
    target.searchParams.set('view', 'dar');
    if (count === 1) target.searchParams.set('darId', darId);
    await registration.showNotification('DCS • มีคำขอ DAR ใหม่', {
      body: count === 1 ? `${darId} รอ DCC ตรวจสอบ` : `มีคำขอใหม่ ${count} ใบ รอ DCC ตรวจสอบ`,
      icon: new URL('dcs-app-icon.svg', document.baseURI).href,
      tag: 'dcc-dar-' + darId, data: { url: target.href },
    });
  } catch { /* Permission may have been revoked while the app was hidden. */ }
}
