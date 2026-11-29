const { app, BrowserWindow, ipcMain, globalShortcut, shell, dialog, Menu, Tray, Notification, desktopCapturer, session, nativeImage, clipboard } = require('electron');
const { autoUpdater } = require('electron-updater');
const { setupUpdater } = require('./updater');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const PTT_KEYS = require('./ptt-keys');
const GAME_CATALOG = require('./game-catalog.json');

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  runApp();
}

function runApp() {
  const ICON_PATH = path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon-mac.png');
  const TRAY_ICON_PATH = path.join(__dirname, 'assets', 'tray-icon.png');
  const CHAT_NOTIFY_DEBOUNCE_MS = 1500;

  let mainWindow;
  let currentPttAccelerator = null;
  let tray = null;
  let updaterCtl = null;
  let backgroundPref = false;
  let isQuitting = false;
  ipcMain.handle('app-info', event => isTrustedSender(event) ? { version: app.getVersion(), packaged: app.isPackaged } : null);
  ipcMain.handle('copy-text', async (event, text) => {
    if (!isTrustedSender(event) || typeof text !== 'string' || text.length > 1024) throw new Error('Invalid clipboard request');
    await clipboard.writeText(text);
    return true;
  });
  ipcMain.handle('check-app-update', async event => {
    if (!isTrustedSender(event) || !updaterCtl) return false;
    await updaterCtl.check(true); return true;
  });
  ipcMain.on('quit-app', event => { if (isTrustedSender(event)) { isQuitting = true; app.quit(); } });
  let screenSources = new Map();
  let selectedScreen = null;
  ipcMain.handle('screen-sources', async event => {
    if (!isTrustedSender(event)) return [];
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: true });
    screenSources = new Map(sources.map(source => [source.id, source]));
    return sources.map(source => ({ id: source.id, name: source.name, thumbnail: source.thumbnail.toDataURL(), type: source.id.startsWith('screen:') ? 'screen' : 'window' }));
  });
  ipcMain.handle('screen-select', (event, id) => {
    if (!isTrustedSender(event) || !screenSources.has(id)) return false;
    selectedScreen = { source: screenSources.get(id), expires: Date.now() + 30000 };
    screenSources.clear();
    return true;
  });

  const callNotifications = new Map(); // roomCode -> Notification
  const chatNotifyState = new Map(); // roomCode -> { timer, count, lastFrom, lastText, showContent }
  const dmNotifyState = new Map(); // fromUsername -> { timer, count, lastText, showContent }
  const communityNotifyState = new Map(); // "serverId:channelId" -> { timer, count, lastFrom, lastText, showContent }

  const GAME_DETECTION_INTERVAL_MS = 20_000;
  const gameCatalogMap = new Map(GAME_CATALOG.map((g) => [g.process.toLowerCase(), g.name]));
  let gameDetectionEnabled = false;
  let gameDetectionTimer = null;
  let lastDetectedGame = null;

  if (process.platform === 'win32') {
    app.setAppUserModelId('com.aloapp.seslisohbet');
  }

  function windowPrefsPath() {
    return path.join(app.getPath('userData'), 'window-prefs.json');
  }

  function readWindowPrefs() {
    try {
      return JSON.parse(fs.readFileSync(windowPrefsPath(), 'utf8'));
    } catch {
      return {};
    }
  }

  function writeWindowPrefs(prefs) {
    try {
      fs.writeFileSync(windowPrefsPath(), JSON.stringify(prefs));
    } catch {
      // sabit ayar bulunamazsa "ilk seferde bildir" davranisi tekrar tetiklenir; kritik degil
    }
  }

  const windowPrefs = readWindowPrefs();

  function isTrustedSender(event) {
    return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
  }

  function isNonEmptyString(value, maxLen = 200) {
    return typeof value === 'string' && value.length > 0 && value.length <= maxLen;
  }

  function shouldShowBackgroundNotification() {
    if (!mainWindow || mainWindow.isDestroyed()) return true;
    return !mainWindow.isVisible() || mainWindow.isMinimized() || !mainWindow.isFocused();
  }

  function showAndFocus() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  }

  function showSystemNotification({ title, body, silent = false }) {
    if (!Notification.isSupported()) return null;
    const notification = new Notification({ title, body, silent, icon: ICON_PATH });
    notification.show();
    return notification;
  }

  // ---- oyun algilama (opsiyonel, kullanici Ayarlar'dan acmadikca hic calismaz) ----
  // Windows 'tasklist' ile calisan islemleri okuyup bilinen oyun listesiyle
  // (game-catalog.json) eslestirir. Baska hicbir surec/pencere bilgisi
  // toplanmaz veya gonderilmez; yalnizca eslesen oyunun adi arkadaslarla
  // paylasilir.
  function parseTasklistOutput(stdout) {
    const names = new Set();
    for (const line of stdout.split(/\r?\n/)) {
      const match = line.match(/^"([^"]+)"/);
      if (match) names.add(match[1].toLowerCase().replace(/\.exe$/, ''));
    }
    return names;
  }

  function detectRunningGame() {
    return new Promise((resolve) => {
      execFile('tasklist', ['/fo', 'csv', '/nh'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const running = parseTasklistOutput(stdout);
        for (const [proc, name] of gameCatalogMap) {
          if (running.has(proc)) return resolve(name);
        }
        resolve(null);
      });
    });
  }

  async function pollGameDetection() {
    if (!gameDetectionEnabled) return;
    const detected = await detectRunningGame();
    if (detected !== lastDetectedGame) {
      lastDetectedGame = detected;
      mainWindow?.webContents.send('game-detected', { game: detected });
    }
  }

  function startGameDetection() {
    if (gameDetectionTimer) return;
    void pollGameDetection();
    gameDetectionTimer = setInterval(() => void pollGameDetection(), GAME_DETECTION_INTERVAL_MS);
  }

  function stopGameDetection() {
    if (gameDetectionTimer) {
      clearInterval(gameDetectionTimer);
      gameDetectionTimer = null;
    }
    if (lastDetectedGame !== null) {
      lastDetectedGame = null;
      mainWindow?.webContents.send('game-detected', { game: null });
    }
  }

  function createWindow() {
    mainWindow = new BrowserWindow({
      width: 1180,
      height: 780,
      minWidth: 720,
      minHeight: 560,
      resizable: true,
      autoHideMenuBar: false,
      backgroundColor: '#0a0a0a',
      icon: ICON_PATH,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    mainWindow.loadFile('index.html');

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(url);
      return { action: 'deny' };
    });

    mainWindow.webContents.on('will-navigate', (event, url) => {
      const current = mainWindow.webContents.getURL();
      if (url !== current) event.preventDefault();
    });

    mainWindow.on('close', (event) => {
      if (isQuitting || !backgroundPref) return;
      event.preventDefault();
      mainWindow.hide();
      if (!windowPrefs.backgroundNoticeShown) {
        windowPrefs.backgroundNoticeShown = true;
        writeWindowPrefs(windowPrefs);
        showSystemNotification({
          title: 'Alo // Voice arka planda çalışıyor',
          body: 'Görüşmen ve bağlantın sürüyor. Tamamen kapatmak için tepsi simgesinden "Çıkış"ı seç.',
        });
      }
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  }

  function createTray() {
    const trayImage = nativeImage.createFromPath(TRAY_ICON_PATH);
    if (process.platform === 'darwin') trayImage.setTemplateImage(true);
    tray = new Tray(trayImage);
    tray.setToolTip('Alo // Voice');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Uygulamayı Aç', click: showAndFocus },
        {
          label: 'Güncellemeleri Denetle',
          click: () => {
            if (updaterCtl) void updaterCtl.check(true).catch(() => {});
          },
        },
        { type: 'separator' },
        {
          label: 'Çıkış',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ])
    );
    tray.on('double-click', showAndFocus);
  }

  app.whenReady().then(() => {
    if (process.platform === 'darwin') app.dock?.setIcon(ICON_PATH);
    session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
      try {
        const selection = selectedScreen; selectedScreen = null;
        if (!selection || selection.expires < Date.now() || request.frame !== mainWindow?.webContents.mainFrame) return callback({});
        callback({ video: selection.source, ...(request.audioRequested && process.platform === 'win32' ? { audio: 'loopback' } : {}) });
      } catch { callback({}); }
    });
    createWindow();
    updaterCtl = setupUpdater({ app, autoUpdater, dialog, Menu, shell, getWindow: () => mainWindow });
    createTray();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('second-instance', () => {
    showAndFocus();
  });

  function unregisterPtt() {
    if (currentPttAccelerator) {
      globalShortcut.unregister(currentPttAccelerator);
      currentPttAccelerator = null;
    }
  }

  ipcMain.on('register-ptt-shortcut', (event, config) => {
    const key = config && config.key;
    if (!PTT_KEYS.includes(key)) return;

    unregisterPtt();
    const success = globalShortcut.register(key, () => {
      mainWindow?.webContents.send('ptt-toggle');
    });
    currentPttAccelerator = success ? key : null;
    event.reply('ptt-register-result', { success, key });
  });

  ipcMain.on('unregister-ptt-shortcut', () => {
    unregisterPtt();
  });

  ipcMain.on('set-background-pref', (event, value) => {
    if (!isTrustedSender(event)) return;
    backgroundPref = value === true;
  });

  ipcMain.handle('get-launch-at-login', (event) => {
    if (!isTrustedSender(event)) return false;
    if (!app.isPackaged || process.platform !== 'win32') return false;
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.on('set-launch-at-login', (event, value) => {
    if (!isTrustedSender(event)) return;
    if (!app.isPackaged || process.platform !== 'win32') return;
    app.setLoginItemSettings({ openAtLogin: value === true });
  });

  ipcMain.on('set-game-detection-enabled', (event, value) => {
    if (!isTrustedSender(event)) return;
    gameDetectionEnabled = value === true;
    if (gameDetectionEnabled) startGameDetection();
    else stopGameDetection();
  });

  ipcMain.on('notify-incoming-call', (event, payload) => {
    if (!isTrustedSender(event)) return;
    const { fromUsername, roomCode } = payload || {};
    if (!isNonEmptyString(fromUsername, 64) || !isNonEmptyString(roomCode, 64)) return;
    if (!shouldShowBackgroundNotification()) return;

    const existing = callNotifications.get(roomCode);
    if (existing) existing.close();

    const notification = showSystemNotification({ title: 'Gelen arama', body: `${fromUsername} seni arıyor` });
    if (!notification) return;
    notification.on('click', () => showAndFocus());
    notification.on('close', () => {
      if (callNotifications.get(roomCode) === notification) callNotifications.delete(roomCode);
    });
    callNotifications.set(roomCode, notification);
  });

  ipcMain.on('clear-call-notification', (event, payload) => {
    if (!isTrustedSender(event)) return;
    const { roomCode } = payload || {};
    if (!isNonEmptyString(roomCode, 64)) return;
    const existing = callNotifications.get(roomCode);
    if (existing) {
      existing.close();
      callNotifications.delete(roomCode);
    }
  });

  ipcMain.on('notify-friend-request', (event, payload) => {
    if (!isTrustedSender(event)) return;
    const { fromUsername } = payload || {};
    if (!isNonEmptyString(fromUsername, 64)) return;
    if (!shouldShowBackgroundNotification()) return;

    const notification = showSystemNotification({
      title: 'Arkadaşlık isteği',
      body: `${fromUsername} sana arkadaşlık isteği gönderdi`,
    });
    notification?.on('click', () => {
      showAndFocus();
      mainWindow?.webContents.send('notification-friend-request-clicked');
    });
  });

  ipcMain.on('notify-chat-message', (event, payload) => {
    if (!isTrustedSender(event)) return;
    const { roomCode, fromUsername, text, showContent } = payload || {};
    if (!isNonEmptyString(roomCode, 64) || !isNonEmptyString(fromUsername, 64) || typeof text !== 'string') return;
    if (!shouldShowBackgroundNotification()) return;

    let state = chatNotifyState.get(roomCode);
    if (!state) {
      state = { timer: null, count: 0, lastFrom: '', lastText: '', showContent: false };
      chatNotifyState.set(roomCode, state);
    }
    state.count += 1;
    state.lastFrom = fromUsername;
    state.lastText = text.slice(0, 120);
    state.showContent = showContent === true;
    if (state.timer) return;

    state.timer = setTimeout(() => {
      chatNotifyState.delete(roomCode);
      const body =
        state.count > 1
          ? `${state.count} yeni mesaj`
          : state.showContent
          ? `${state.lastFrom}: ${state.lastText}`
          : `${state.lastFrom}: Yeni mesaj`;
      const notification = showSystemNotification({ title: 'Sohbet', body });
      notification?.on('click', () => {
        showAndFocus();
        mainWindow?.webContents.send('notification-chat-clicked', { roomCode });
      });
    }, CHAT_NOTIFY_DEBOUNCE_MS);
  });

  ipcMain.on('notify-dm-message', (event, payload) => {
    if (!isTrustedSender(event)) return;
    const { fromUsername, text, showContent } = payload || {};
    if (!isNonEmptyString(fromUsername, 64) || typeof text !== 'string') return;
    if (!shouldShowBackgroundNotification()) return;

    let state = dmNotifyState.get(fromUsername);
    if (!state) {
      state = { timer: null, count: 0, lastText: '', showContent: false };
      dmNotifyState.set(fromUsername, state);
    }
    state.count += 1;
    state.lastText = text.slice(0, 120);
    state.showContent = showContent === true;
    if (state.timer) return;

    state.timer = setTimeout(() => {
      dmNotifyState.delete(fromUsername);
      const body =
        state.count > 1
          ? `${state.count} yeni mesaj`
          : state.showContent
          ? state.lastText
          : 'Yeni mesaj';
      const notification = showSystemNotification({ title: `${fromUsername} (DM)`, body });
      notification?.on('click', () => {
        showAndFocus();
        mainWindow?.webContents.send('notification-dm-clicked', { fromUsername });
      });
    }, CHAT_NOTIFY_DEBOUNCE_MS);
  });

  ipcMain.on('notify-community-message', (event, payload) => {
    if (!isTrustedSender(event)) return;
    const { serverId, channelId, channelName, fromUsername, text, showContent } = payload || {};
    if (!Number.isInteger(serverId) || !Number.isInteger(channelId)) return;
    if (!isNonEmptyString(channelName, 40) || !isNonEmptyString(fromUsername, 64) || typeof text !== 'string') return;
    if (!shouldShowBackgroundNotification()) return;

    const key = `${serverId}:${channelId}`;
    let state = communityNotifyState.get(key);
    if (!state) {
      state = { timer: null, count: 0, lastFrom: '', lastText: '', showContent: false };
      communityNotifyState.set(key, state);
    }
    state.count += 1;
    state.lastFrom = fromUsername;
    state.lastText = text.slice(0, 120);
    state.showContent = showContent === true;
    if (state.timer) return;

    state.timer = setTimeout(() => {
      communityNotifyState.delete(key);
      const body =
        state.count > 1
          ? `${state.count} yeni mesaj`
          : state.showContent
          ? `${state.lastFrom}: ${state.lastText}`
          : `${state.lastFrom}: Yeni mesaj`;
      const notification = showSystemNotification({ title: `# ${channelName}`, body });
      notification?.on('click', () => {
        showAndFocus();
        mainWindow?.webContents.send('notification-community-clicked', { serverId, channelId });
      });
    }, CHAT_NOTIFY_DEBOUNCE_MS);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (tray) {
      tray.destroy();
      tray = null;
    }
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    for (const state of chatNotifyState.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    chatNotifyState.clear();
    for (const state of dmNotifyState.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    dmNotifyState.clear();
    for (const state of communityNotifyState.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    communityNotifyState.clear();
    if (gameDetectionTimer) {
      clearInterval(gameDetectionTimer);
      gameDetectionTimer = null;
    }
  });
}
