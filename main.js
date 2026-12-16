const { app, BrowserWindow, session, ipcMain, dialog, shell, safeStorage, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const fsPromises = require('fs').promises;
const { autoUpdater } = require('electron-updater');
const { Worker } = require('worker_threads');
const { processInvoiceXMLFile, parseInvoiceXML, classifyInvoice } = require('./invoice_matcher');
const { solveSvgCaptcha } = require('./captcha_solver');

// Lazy-loaded heavy modules — only imported on first use to speed up app startup
let _JSZip = null;
function getJSZip() {
  if (!_JSZip) _JSZip = require('jszip');
  return _JSZip;
}



// Thiết lập tên ứng dụng và thư mục userData nhất quán giữa Dev và Production để duy trì session
app.name = 'Invoice Batch Downloader';
app.setPath('userData', path.join(app.getPath('appData'), 'Invoice Batch Downloader'));

// Cấu hình thư mục lưu mặc định
let downloadDestination = path.join(app.getPath('downloads'), 'InvoicesAuto');
fs.mkdirSync(downloadDestination, { recursive: true }); // recursive: true is a no-op if dir exists

let activeMst = null;
let organizeFoldersByMst = false;

function getTemplatesDir(type) {
  const isSelling = type === 'selling' || type === 'ban-ra';
  const subFolder = isSelling ? 'ban-ra' : 'mua-vao';
  const folderCandidates = isSelling ? ['ban-ra', 'selling'] : ['mua-vao', 'buying'];

  const findExistingFolder = (baseDir) => {
    for (const folder of folderCandidates) {
      const p = path.join(baseDir, 'assets', folder);
      if (fs.existsSync(p)) return p;
    }
    return null;
  };

  // Trong môi trường phát triển (chưa đóng gói), ưu tiên sử dụng trực tiếp thư mục assets trong dự án
  if (!app.isPackaged) {
    const devPath = findExistingFolder(app.getAppPath());
    if (devPath) return devPath;
    return path.join(app.getAppPath(), 'assets', subFolder);
  }

  // Option 1: Next to the executable (cho phép ghi đè mẫu ở môi trường sản xuất)
  const exeDir = path.dirname(app.getPath('exe'));
  const exeTemplates = findExistingFolder(exeDir);
  if (exeTemplates) return exeTemplates;

  // Option 2: In the download destination parent directory (Downloads/assets/mua-vao or /ban-ra)
  const downloadParentDir = path.dirname(downloadDestination);
  const downloadTemplates = findExistingFolder(downloadParentDir);
  if (downloadTemplates) return downloadTemplates;

  // Auto-copy default template files from app packages
  const userTemplatesFolder = path.join(downloadParentDir, 'assets', subFolder);
  if (!fs.existsSync(userTemplatesFolder)) {
    try {
      fs.mkdirSync(userTemplatesFolder, { recursive: true });
      const defaultAppTemplates = findExistingFolder(app.getAppPath()) || path.join(app.getAppPath(), 'assets', subFolder);
      if (fs.existsSync(defaultAppTemplates)) {
        const files = fs.readdirSync(defaultAppTemplates);
        Promise.all(files.map(file =>
          fsPromises.copyFile(path.join(defaultAppTemplates, file), path.join(userTemplatesFolder, file))
        )).catch(err => console.error('Error copying templates:', err));
      }
    } catch (e) {
      console.error(`Lỗi tạo thư mục templates ${subFolder} ở Downloads:`, e);
    }
  }
  if (fs.existsSync(userTemplatesFolder)) return userTemplatesFolder;

  return path.join(app.getAppPath(), 'assets', subFolder);
}

const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');

let cachedSettings = null;

function loadSettings() {
  if (cachedSettings !== null) return cachedSettings;
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      cachedSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    } else {
      cachedSettings = {};
    }
  } catch (e) {
    console.error('Lỗi đọc settings.json:', e);
    cachedSettings = {};
  }
  return cachedSettings;
}

function saveSetting(key, value) {
  try {
    const settings = loadSettings();
    settings[key] = value;
    cachedSettings = settings;
    fsPromises.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2)).catch(e => {
      console.error('Lỗi lưu settings.json:', e);
    });
  } catch (e) {
    console.error('Lỗi cập nhật settings:', e);
  }
}

// Load initial settings
const _initSettings = loadSettings();
organizeFoldersByMst = _initSettings.organizeFoldersByMst !== undefined ? !!_initSettings.organizeFoldersByMst : true;

const ACCOUNTS_FILE = path.join(app.getPath('userData'), 'accounts.json');

let cachedAccounts = null;

async function loadAccounts() {
  if (cachedAccounts !== null) return cachedAccounts;
  try {
    const exists = await fsPromises.access(ACCOUNTS_FILE).then(() => true).catch(() => false);
    if (exists) {
      const data = await fsPromises.readFile(ACCOUNTS_FILE, 'utf8');
      cachedAccounts = JSON.parse(data);
    } else {
      cachedAccounts = [];
    }
  } catch (e) {
    console.error('Lỗi đọc accounts.json:', e);
    cachedAccounts = [];
  }
  return cachedAccounts;
}

async function saveAccountsData(accounts) {
  cachedAccounts = accounts;
  try {
    await fsPromises.writeFile(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2));
  } catch (e) {
    console.error('Lỗi lưu accounts.json:', e);
  }
}

const HISTORY_FILE = path.join(app.getPath('userData'), 'history.json');
let cachedHistory = null;

async function loadHistory() {
  if (cachedHistory !== null) return cachedHistory;
  try {
    const exists = await fsPromises.access(HISTORY_FILE).then(() => true).catch(() => false);
    if (exists) {
      const data = await fsPromises.readFile(HISTORY_FILE, 'utf8');
      cachedHistory = JSON.parse(data);
    } else {
      cachedHistory = [];
    }
  } catch (e) {
    console.error('Lỗi đọc history.json:', e);
    cachedHistory = [];
  }
  return cachedHistory;
}

async function saveHistoryData(history) {
  cachedHistory = history;
  try {
    await fsPromises.writeFile(HISTORY_FILE, JSON.stringify(history, null, 2));
  } catch (e) {
    console.error('Lỗi lưu history.json:', e);
  }
}

let batchDownloadWindow;
let pendingOperations = [];
let customSessionInitialized = false;

function openBatchDownloadWindow() {
  if (batchDownloadWindow && !batchDownloadWindow.isDestroyed()) {
    batchDownloadWindow.focus();
    return;
  }

  const customSession = session.fromPartition('persist:invoice-session');

  batchDownloadWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false, // Ẩn window khi mới tạo để tránh màn hình trắng
    backgroundColor: '#ffffff', // Set màu nền để nếu có delay cũng không bị chói
    icon: path.join(__dirname, 'app_icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: 'persist:invoice-session'
    }
  });

  // Chỉ hiện window khi đã render xong HTML/CSS (khắc phục lỗi màn hình trắng)
  batchDownloadWindow.once('ready-to-show', () => {
    batchDownloadWindow.maximize();
    batchDownloadWindow.show();
  });

  // Ngăn chặn đóng app vô tình khi đang có batch download chạy
  batchDownloadWindow.on('close', (e) => {
    if (pendingOperations.length > 0) {
      const choice = dialog.showMessageBoxSync(batchDownloadWindow, {
        type: 'warning',
        buttons: ['Đóng ứng dụng', 'Tiếp tục tải'],
        defaultId: 1,
        cancelId: 1,
        title: 'Đang tải hóa đơn',
        message: 'Quy trình tải hóa đơn đang chạy. Đóng ứng dụng sẽ hủy toàn bộ tiến trình.',
        detail: `Hiện có ${pendingOperations.length} thao tác đang chờ xử lý.`
      });
      if (choice === 1) {
        e.preventDefault();
      }
    }
  });

  // Xử lý khi load trang bị lỗi (mất mạng, timeout, server sập...)
  batchDownloadWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.error('Lỗi tải trang:', errorDescription);
    // Tự động tải lại sau 5 giây nếu lỗi
    setTimeout(() => {
      if (batchDownloadWindow && !batchDownloadWindow.isDestroyed()) {
        batchDownloadWindow.loadURL('https://hoadondientu.gdt.gov.vn/');
      }
    }, 5000);
  });

  // Xử lý khi tiến trình render bị crash (màn hình trắng)
  batchDownloadWindow.webContents.on('render-process-gone', (event, details) => {
    console.error('Renderer process bị crash:', details.reason);
    if (details.reason === 'crashed' || details.reason === 'oom') {
      setTimeout(() => {
        if (batchDownloadWindow && !batchDownloadWindow.isDestroyed()) {
          batchDownloadWindow.reload();
        }
      }, 1000);
    }
  });

  // Security: Ngăn chặn điều hướng ngoài trang chủ
  batchDownloadWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('https://hoadondientu.gdt.gov.vn') && !url.startsWith('http://hoadondientu.gdt.gov.vn')) {
      event.preventDefault();
      console.log('Chặn điều hướng tới:', url);
    }
  });

  if (!customSessionInitialized) {
    customSessionInitialized = true;

    // Cookie persistence đã được xử lý trong app.whenReady() với debouncing tối ưu hơn.
    // Chỉ giữ lại will-download handler ở đây.

    customSession.on('will-download', (event, item, webContents) => {
      // Ghép nối với operation đang chờ tải
      const now = Date.now();
      const matchedOpIndex = pendingOperations.findIndex(op => now - op.timestamp < 60000);
      let opId = null;
      let invoiceType = 'buying';
      if (matchedOpIndex >= 0) {
        opId = pendingOperations[matchedOpIndex].operationId;
        invoiceType = pendingOperations[matchedOpIndex].invoiceType || 'buying';
        // Hủy timer no-download-started vì download đã bắt đầu
        if (pendingOperations[matchedOpIndex].noDownloadTimer) {
          clearTimeout(pendingOperations[matchedOpIndex].noDownloadTimer);
        }
        pendingOperations.splice(matchedOpIndex, 1);
      }

      // Không hiện hộp thoại hỏi chỗ lưu, tạo tên file duy nhất
      let originalFileName = item.getFilename();
      let fileName = originalFileName;

      // Nếu có opId (chứa thông tin trang-dòng-timestamp), ta ghép vào tên file để dễ phân biệt
      if (opId) {
        const ext = path.extname(originalFileName);
        const base = path.basename(originalFileName, ext);
        fileName = `${base}_${opId}${ext}`;
      }

      let actualDestination = downloadDestination;
      if (organizeFoldersByMst && activeMst) {
        actualDestination = path.join(downloadDestination, activeMst);
        fs.mkdirSync(actualDestination, { recursive: true });
      }
      let savePath = path.join(actualDestination, fileName);

      // Đảm bảo tuyệt đối không đè file nếu file đã tồn tại
      let counter = 1;
      while (fs.existsSync(savePath)) {
        const ext = path.extname(fileName);
        const base = path.basename(fileName, ext);
        savePath = path.join(actualDestination, `${base} (${counter})${ext}`);
        counter++;
      }

      item.setSavePath(savePath);

      item.on('updated', (event, state) => {
        if (state === 'interrupted') {
          console.log('Download is interrupted but can be resumed');
        } else if (state === 'progressing') {
          if (item.isPaused()) {
            console.log('Download is paused');
          }
          // Removed spammy console.log(`Received bytes: ...`)
        }
      });

      item.once('done', async (event, state) => {
        if (state === 'completed') {
          console.log('Download successfully:', savePath);

          let finalStatus = 'success';
          let failReason = null;
          const xmlFilesToProcess = [];

          // Tự động giải nén XML và xoá ZIP
          if (savePath.toLowerCase().endsWith('.zip')) {
            try {
              const fileData = await fsPromises.readFile(savePath);
              const zip = await getJSZip().loadAsync(fileData);
              let extractedCount = 0;
              const promises = [];

              const destDir = path.dirname(savePath);
              const baseName = path.basename(savePath, '.zip');

              zip.forEach((relativePath, zipEntry) => {
                const entryName = zipEntry.name.toLowerCase();
                if (!zipEntry.dir && (entryName === 'invoice.xml' || entryName.endsWith('/invoice.xml'))) {
                  promises.push((async () => {
                    const content = await zipEntry.async("nodebuffer");
                    let destFileName = `${baseName}.xml`;
                    let destPath = path.join(destDir, destFileName);

                    let counter = 1;
                    while (fs.existsSync(destPath)) {
                      destFileName = `${baseName}_${counter}.xml`;
                      destPath = path.join(destDir, destFileName);
                      counter++;
                    }

                    await fsPromises.writeFile(destPath, content);
                    xmlFilesToProcess.push(destPath);
                    extractedCount++;
                  })());
                }
              });

              await Promise.all(promises);

              // Nếu giải nén thành công, xoá file zip
              if (extractedCount > 0) {
                try {
                  await fsPromises.unlink(savePath);
                  console.log('Extracted XML and deleted ZIP:', savePath);
                } catch (e) {
                  console.error('Không thể xóa file ZIP:', e);
                }
              } else {
                console.log('No invoice.xml found in ZIP:', savePath);
              }
            } catch (err) {
              console.error('Error extracting ZIP:', err);
              finalStatus = 'error';
              failReason = 'Lỗi giải nén ZIP';
            }
          } else if (savePath.toLowerCase().endsWith('.xml')) {
            xmlFilesToProcess.push(savePath);
          }

          let reviewItems = [];
          let skippedReasons = [];
          if (finalStatus === 'success' && xmlFilesToProcess.length > 0) {
            for (const xmlFile of xmlFilesToProcess) {
              try {
                const invoice = parseInvoiceXML(xmlFile);
                if (invoice) {
                  let actualType = invoiceType;
                  if (activeMst) {
                    if (invoice.nban_mst === activeMst) actualType = 'selling';
                    else if (invoice.nmua_mst === activeMst) actualType = 'buying';
                  }
                  // Resolve templateDir using actualType (after auto-detection) so the
                  // correct buying/ or selling/ folder is used downstream
                  const templateDir = getTemplatesDir(actualType);
                  if (fs.existsSync(templateDir)) {
                    const rankings = classifyInvoice(invoice, actualType);
                    const best = rankings[0] || {};
                    reviewItems.push({
                      xmlPath: xmlFile,
                      invoiceNumber: invoice.so_hdon,
                      nbanTen: invoice.nban_ten,
                      nbanMst: invoice.nban_mst,
                      nbanDchi: invoice.nban_dchi,
                      nmuaTen: invoice.nmua_ten,
                      nmuaMst: invoice.nmua_mst,
                      nmuaDchi: invoice.nmua_dchi,
                      ngayLap: invoice.ngay_lap,
                      tongChuaThue: invoice.tong_chua_thue || 0,
                      tongThue: invoice.tong_thue || 0,
                      tongThanhToan: invoice.tong_thanh_toan || 0,
                      items: invoice.items || [],
                      template: best.file,
                      templateName: best.name,
                      score: best.score !== undefined ? best.score : 80,
                      reasons: best.reasons || [],
                      invoiceType: actualType,
                      templateDir: templateDir,
                      outputDir: path.dirname(xmlFile),
                      invoiceData: invoice
                    });
                  } else {
                    skippedReasons.push("Không tìm thấy thư mục mẫu");
                  }
                } else {
                  skippedReasons.push("Không thể parse XML");
                }
              } catch (err) {
                console.error('Error processing XML for MISA:', err);
                skippedReasons.push(`Lỗi xử lý: ${err.message}`);
              }
            }
          }

          if (batchDownloadWindow && !batchDownloadWindow.isDestroyed()) {
            const payload = {
              operationId: opId,
              fileName,
              status: finalStatus,
              reason: failReason
            };
            if (reviewItems.length > 0) {
              payload.reviewItems = reviewItems;
            } else if (skippedReasons.length > 0) {
              payload.misaSkipped = true;
              payload.misaReason = skippedReasons.join(', ');
            }
            batchDownloadWindow.webContents.send('download-completed', payload);
          }
        } else {
          console.log(`Download failed: ${state}`);
          if (batchDownloadWindow && !batchDownloadWindow.isDestroyed()) {
            batchDownloadWindow.webContents.send('download-completed', { operationId: opId, fileName, status: 'error', reason: state });
          }
        }
      });
    });
  }

  batchDownloadWindow.loadURL('https://hoadondientu.gdt.gov.vn/');
}

app.whenReady().then(() => {
  // Tự động chuyển session cookies thành persistent cookies để duy trì trạng thái đăng nhập
  // Debounced: batch cookie persistence to avoid hammering the store on rapid page loads
  const customSession = session.fromPartition('persist:invoice-session');
  const pendingCookies = new Map();
  let cookieFlushTimer = null;

  function flushPendingCookies() {
    const batch = Array.from(pendingCookies.values());
    pendingCookies.clear();
    cookieFlushTimer = null;
    batch.forEach(async (cookieData) => {
      try {
        await customSession.cookies.set(cookieData);
      } catch (err) {
        console.error('Lỗi khi đổi session cookie thành persistent cookie:', err);
      }
    });
  }

  customSession.cookies.on('changed', (event, cookie, cause, removed) => {
    if (removed) return;
    if (cookie.session) {
      const url = `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`;
      const expirationDate = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60; // Hết hạn sau 30 ngày
      const key = `${cookie.domain}|${cookie.path}|${cookie.name}`;
      pendingCookies.set(key, {
        url, name: cookie.name, value: cookie.value,
        domain: cookie.domain, path: cookie.path,
        secure: cookie.secure, httpOnly: cookie.httpOnly,
        expirationDate
      });
      if (!cookieFlushTimer) {
        cookieFlushTimer = setTimeout(flushPendingCookies, 200);
      }
    }
  });

  openBatchDownloadWindow();

  // === Menu Setup ===
  const menuTemplate = [
    {
      label: 'Công cụ',
      submenu: [
        {
          label: 'Kiểm tra cập nhật',
          click: () => {
            isManualUpdateCheck = true;
            if (!app.isPackaged) {
              dialog.showMessageBox(batchDownloadWindow, {
                type: 'info',
                title: 'Kiểm tra cập nhật',
                message: 'Chức năng cập nhật chỉ khả dụng khi ứng dụng đã được đóng gói (build).',
                buttons: ['OK']
              });
              isManualUpdateCheck = false;
              return;
            }

            try {
              const checkPromise = autoUpdater.checkForUpdates();
              if (checkPromise && typeof checkPromise.catch === 'function') {
                checkPromise.catch(err => {
                  if (isManualUpdateCheck) {
                    dialog.showMessageBox(batchDownloadWindow, {
                      type: 'error',
                      title: 'Lỗi cập nhật',
                      message: 'Không thể kiểm tra cập nhật:\n' + (err.message || err),
                      buttons: ['OK']
                    });
                    isManualUpdateCheck = false;
                  }
                });
              } else {
                // If it returned null/undefined but didn't throw
                if (isManualUpdateCheck) {
                  dialog.showMessageBox(batchDownloadWindow, {
                    type: 'error',
                    title: 'Lỗi cập nhật',
                    message: 'Không thể kiểm tra cập nhật (Updater trả về null).',
                    buttons: ['OK']
                  });
                  isManualUpdateCheck = false;
                }
              }
            } catch (err) {
              if (isManualUpdateCheck) {
                dialog.showMessageBox(batchDownloadWindow, {
                  type: 'error',
                  title: 'Lỗi cập nhật',
                  message: 'Không thể kiểm tra cập nhật:\n' + (err.message || err),
                  buttons: ['OK']
                });
                isManualUpdateCheck = false;
              }
            }
          }
        },
        { type: 'separator' },
        { role: 'toggleDevTools', label: 'Bật/Tắt DevTools' },
        { role: 'reload', label: 'Tải lại' },
        { role: 'quit', label: 'Thoát' }
      ]
    }
  ];
  const menu = Menu.buildFromTemplate(menuTemplate);
  Menu.setApplicationMenu(menu);

  // === Auto-Updater Setup ===
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  let isManualUpdateCheck = false;
  let isManualDownload = false;

  // Forward update events to renderer
  function sendUpdateStatus(channel, data) {
    if (batchDownloadWindow && !batchDownloadWindow.isDestroyed()) {
      batchDownloadWindow.webContents.send(channel, { ...data, isManual: isManualUpdateCheck });
    }
  }

  autoUpdater.on('checking-for-update', () => {
    sendUpdateStatus('update-status', { status: 'checking' });
  });

  autoUpdater.on('update-available', (info) => {
    sendUpdateStatus('update-status', {
      status: 'available',
      version: info.version,
      releaseNotes: info.releaseNotes || '',
      releaseDate: info.releaseDate || ''
    });

    if (isManualUpdateCheck) {
      dialog.showMessageBox(batchDownloadWindow, {
        type: 'info',
        title: 'Có bản cập nhật mới',
        message: `Đã tìm thấy phiên bản mới (${info.version}). Bạn có muốn tải về và cài đặt ngay không?`,
        buttons: ['Tải về', 'Bỏ qua'],
        cancelId: 1
      }).then((result) => {
        if (result.response === 0) {
          isManualDownload = true;
          autoUpdater.downloadUpdate();
        } else {
          // If user skips, hide the checking banner in frontend
          sendUpdateStatus('update-status', { status: 'cancelled' });
          isManualUpdateCheck = false;
        }
      });
    } else {
      // Tự động tải ngầm
      autoUpdater.downloadUpdate();
    }
  });

  autoUpdater.on('update-not-available', (info) => {
    sendUpdateStatus('update-status', {
      status: 'not-available',
      version: info.version
    });

    if (isManualUpdateCheck) {
      dialog.showMessageBox(batchDownloadWindow, {
        type: 'info',
        title: 'Kiểm tra cập nhật',
        message: 'Bạn đang sử dụng phiên bản mới nhất.',
        buttons: ['OK']
      });
    }
    isManualUpdateCheck = false;
  });

  autoUpdater.on('download-progress', (progress) => {
    sendUpdateStatus('update-status', {
      status: 'downloading',
      percent: progress.percent,
      transferred: progress.transferred,
      total: progress.total,
      bytesPerSecond: progress.bytesPerSecond
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    sendUpdateStatus('update-status', {
      status: 'downloaded',
      version: info.version
    });

    if (isManualDownload) {
      dialog.showMessageBox(batchDownloadWindow, {
        type: 'info',
        title: 'Cập nhật sẵn sàng',
        message: `Bản cập nhật ${info.version} đã được tải xuống. Bạn có muốn khởi động lại ứng dụng để cài đặt ngay không?`,
        buttons: ['Khởi động lại ngay', 'Để sau'],
        defaultId: 0,
        cancelId: 1
      }).then((result) => {
        if (result.response === 0) {
          autoUpdater.quitAndInstall(false, true);
        }
      });
      isManualDownload = false;
      isManualUpdateCheck = false;
    } else {
      console.log(`Bản cập nhật ${info.version} đã tải ngầm xong. Sẽ tự cài đặt khi thoát app.`);
      // Quá trình cập nhật ngầm: Không hiển thị popup dialog
    }
  });

  autoUpdater.on('error', (err) => {
    sendUpdateStatus('update-status', {
      status: 'error',
      message: err.message || 'Lỗi kiểm tra cập nhật'
    });

    if (isManualUpdateCheck) {
      dialog.showMessageBox(batchDownloadWindow, {
        type: 'error',
        title: 'Lỗi cập nhật',
        message: 'Có lỗi xảy ra khi kiểm tra cập nhật:\n' + (err.message || ''),
        buttons: ['OK']
      });
    }
    isManualUpdateCheck = false;
    isManualDownload = false;
  });

  // Check for updates on startup (delay 5s to let app fully load)
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(err => {
      console.error('Auto-update check failed:', err);
    });
  }, 5000);


  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      openBatchDownloadWindow();
    }
  });
});

app.on('window-all-closed', async () => {
  const customSession = session.fromPartition('persist:invoice-session');
  await customSession.cookies.flushStore();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Đăng ký phiên tải
ipcMain.handle('arm-download', (event, payload) => {
  const now = Date.now();
  // Dọn dẹp memory leak
  pendingOperations = pendingOperations.filter(op => {
    if (now - op.timestamp >= 60000) {
      if (op.noDownloadTimer) clearTimeout(op.noDownloadTimer);
      return false;
    }
    return true;
  });

  // Timer: nếu sau 2 giây không có will-download event nào, báo lỗi cho renderer
  const noDownloadTimer = setTimeout(() => {
    const opIndex = pendingOperations.findIndex(op => op.operationId === payload.operationId);
    if (opIndex >= 0) {
      pendingOperations.splice(opIndex, 1);
      if (batchDownloadWindow && !batchDownloadWindow.isDestroyed()) {
        batchDownloadWindow.webContents.send('download-completed', {
          operationId: payload.operationId,
          fileName: null,
          status: 'error',
          reason: 'Không có file nào được tải về (server không trả file)'
        });
      }
    }
  }, 2000);

  pendingOperations.push({
    operationId: payload.operationId,
    invoiceType: payload.invoiceType || 'buying',
    timestamp: now,
    noDownloadTimer: noDownloadTimer
  });
  return { success: true };
});

// Lắng nghe sự kiện từ preload nếu muốn đổi thư mục
ipcMain.handle('change-download-folder', async () => {
  const result = await dialog.showOpenDialog(batchDownloadWindow, {
    properties: ['openDirectory']
  });
  if (!result.canceled && result.filePaths.length > 0) {
    downloadDestination = result.filePaths[0];
  }
  return downloadDestination;
});

ipcMain.handle('get-download-folder', () => {
  return downloadDestination;
});

ipcMain.handle('open-folder', (event, folderPath) => {
  const target = folderPath || downloadDestination;
  shell.openPath(target);
});

ipcMain.handle('open-file', (event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    shell.openPath(filePath);
    return { success: true };
  }
  return { success: false, reason: 'File không tồn tại' };
});

// Cho phép renderer gửi "cú click chuột thật" (trusted input event) vào trang web.
// Ant Design Table nhiều khi bỏ qua synthetic click (dispatchEvent) sau khi chuyển
// tab Mua vào ↔ Bán ra → phải gửi mouseDown/mouseUp qua webContents.sendInputEvent
// để mở được chi tiết hóa đơn mà không cần người dùng bấm tay.
ipcMain.on('send-input-event', (event, inputEvents) => {
  try {
    const wc = batchDownloadWindow && !batchDownloadWindow.isDestroyed() ? batchDownloadWindow.webContents : null;
    if (!wc || !Array.isArray(inputEvents)) return;
    for (const evt of inputEvents) {
      if (!evt || typeof evt.type !== 'string') continue;
      wc.sendInputEvent({
        type: evt.type,
        x: evt.x,
        y: evt.y,
        button: evt.button || 'left',
        clickCount: evt.clickCount || 1
      });
    }
  } catch (e) {
    console.error('Lỗi gửi trusted input event:', e);
  }
});

function buildInvoiceXMLString(invoiceData) {
  const escapeXml = (str) => {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  };

  const itemsXml = (invoiceData.items || []).map((it, idx) => `
        <HHDVu>
          <TChat>${escapeXml(it.tchat || '1')}</TChat>
          <STT>${idx + 1}</STT>
          <MHHDVu>${escapeXml(it.ma || '')}</MHHDVu>
          <THHDVu>${escapeXml(it.ten || '')}</THHDVu>
          <DVTinh>${escapeXml(it.dvt || '')}</DVTinh>
          <SLuong>${it.so_luong !== null && it.so_luong !== undefined ? it.so_luong : 1}</SLuong>
          <DGia>${it.don_gia || 0}</DGia>
          <ThTien>${it.thanh_tien || 0}</ThTien>
          <TSuat>${escapeXml(it.thue_suat || '')}</TSuat>
        </HHDVu>`).join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<HDon>
  <DLHDon>
    <TTChung>
      <KHMSHDon>${escapeXml(invoiceData.kh_ms_hdon || '1')}</KHMSHDon>
      <KHHDon>${escapeXml(invoiceData.kh_hdon || 'C26MVT')}</KHHDon>
      <SHDon>${escapeXml(invoiceData.so_hdon || '1')}</SHDon>
      <NLap>${escapeXml(invoiceData.ngay_lap || '')}</NLap>
      <DVTTe>${escapeXml(invoiceData.dvt_te || 'VND')}</DVTTe>
      <HTTToan>${escapeXml(invoiceData.httt || 'CK')}</HTTToan>
    </TTChung>
    <NDHDon>
      <NBan>
        <Ten>${escapeXml(invoiceData.nban_ten || '')}</Ten>
        <MST>${escapeXml(invoiceData.nban_mst || '')}</MST>
        <DChi>${escapeXml(invoiceData.nban_dchi || '')}</DChi>
      </NBan>
      <NMua>
        <Ten>${escapeXml(invoiceData.nmua_ten || '')}</Ten>
        <MST>${escapeXml(invoiceData.nmua_mst || '')}</MST>
        <DChi>${escapeXml(invoiceData.nmua_dchi || '')}</DChi>
      </NMua>
      <DSHHDVu>
        ${itemsXml}
      </DSHHDVu>
      <TToan>
        <TgTCThue>${invoiceData.tong_chua_thue || 0}</TgTCThue>
        <TgTThue>${invoiceData.tong_thue || 0}</TgTThue>
        <TgTTTBSo>${invoiceData.tong_thanh_toan || 0}</TgTTTBSo>
      </TToan>
    </NDHDon>
  </DLHDon>
</HDon>`;
}

ipcMain.handle('save-crawled-invoice-xml', async (event, payload) => {
  try {
    const { invoiceData, invoiceType } = payload;
    if (!invoiceData) throw new Error('Dữ liệu hóa đơn rỗng');

    const destDir = downloadDestination || app.getPath('downloads');
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }

    const xmlContent = buildInvoiceXMLString(invoiceData);
    const cleanSoHdon = (invoiceData.so_hdon || Date.now()).toString().replace(/[^a-zA-Z0-9_-]/g, '');
    let destFileName = `HD_${cleanSoHdon}.xml`;
    let destPath = path.join(destDir, destFileName);

    let counter = 1;
    while (fs.existsSync(destPath)) {
      destFileName = `HD_${cleanSoHdon}_${counter}.xml`;
      destPath = path.join(destDir, destFileName);
      counter++;
    }

    await fsPromises.writeFile(destPath, xmlContent, 'utf8');

    const invoice = parseInvoiceXML(destPath);
    let reviewItems = [];
    if (invoice) {
      let actualType = invoiceType || 'buying';
      if (activeMst) {
        if (invoice.nban_mst === activeMst) actualType = 'selling';
        else if (invoice.nmua_mst === activeMst) actualType = 'buying';
      }
      const templateDir = getTemplatesDir(actualType);
      if (fs.existsSync(templateDir)) {
        const rankings = classifyInvoice(invoice, actualType);
        const best = rankings[0] || {};
        reviewItems.push({
          xmlPath: destPath,
          invoiceNumber: invoice.so_hdon,
          nbanTen: invoice.nban_ten,
          nbanMst: invoice.nban_mst,
          nbanDchi: invoice.nban_dchi,
          nmuaTen: invoice.nmua_ten,
          nmuaMst: invoice.nmua_mst,
          nmuaDchi: invoice.nmua_dchi,
          ngayLap: invoice.ngay_lap,
          tongChuaThue: invoice.tong_chua_thue || 0,
          tongThue: invoice.tong_thue || 0,
          tongThanhToan: invoice.tong_thanh_toan || 0,
          items: invoice.items || [],
          template: best.file,
          templateName: best.name,
          score: best.score !== undefined ? best.score : 80,
          reasons: best.reasons || [],
          invoiceType: actualType,
          templateDir: templateDir,
          outputDir: path.dirname(destPath),
          invoiceData: invoice
        });
      }
    }

    return { success: true, xmlPath: destPath, reviewItems };
  } catch (err) {
    console.error('Lỗi tạo file XML từ dữ liệu crawl:', err);
    return { success: false, reason: err.message };
  }
});


ipcMain.handle('get-templates', () => {
  const buying = [
    { file: 'Don_mua_hang.xls', name: 'Đơn mua hàng' },
    { file: 'Mau_Hop_dong_mua.xls', name: 'Hợp đồng mua hàng' },
    { file: 'Mua_hang_qua_kho.xls', name: 'Mua hàng qua kho' },
    { file: 'Mua_hang_khong_qua_kho.xls', name: 'Mua hàng không qua kho' },
    { file: 'Mua_hang_nhieu_hoa_don_qua_kho.xls', name: 'Mua hàng nhiều hóa đơn qua kho' },
    { file: 'Mua_hang_nhieu_hoa_don_khong_qua_kho.xls', name: 'Mua hàng nhiều hóa đơn không qua kho' },
    { file: 'Mua_dich_vu.xls', name: 'Mua dịch vụ' },
    { file: 'Tra_lai_hang_mua_qua_kho.xls', name: 'Hàng mua trả lại qua kho' },
    { file: 'Tra_lai_hang_mua_khong_qua_kho.xls', name: 'Hàng mua trả lại không qua kho' },
    { file: 'Hang_mua_giam_gia.xls', name: 'Hàng mua giảm giá' }
  ];
  const selling = [
    { file: 'Ban_hang.xls', name: 'Bán hàng' },
    { file: 'Hoa_don_ban_hang.xls', name: 'Hóa đơn bán hàng' },
    { file: 'Hang_ban_giam_gia.xls', name: 'Hàng bán giảm giá' },
    { file: 'Hang_ban_tra_lai.xls', name: 'Hàng bán trả lại' },
    { file: 'Doanh_thu_nhan_truoc.xls', name: 'Doanh thu nhận trước' }
  ];
  return { buying, selling };
});

ipcMain.handle('get-history', async () => {
  return await loadHistory();
});

ipcMain.handle('add-history', async (event, newItems) => {
  const history = await loadHistory();
  history.unshift(...newItems);
  if (history.length > 2000) history.length = 2000;
  await saveHistoryData(history);
  return { success: true };
});

ipcMain.handle('clear-history', async () => {
  await saveHistoryData([]);
  return { success: true };
});

ipcMain.handle('prepare-history-reexport', async (event, payload = {}) => {
  try {
    const { sessionId, invoiceTypes, invoiceType } = payload || {};
    if (!sessionId) {
      return { success: false, reason: 'Không tìm thấy lượt tải này trong lịch sử.' };
    }

    const history = await loadHistory();
    const session = history.find(item => String(item.id) === String(sessionId));
    if (!session || !Array.isArray(session.invoices) || session.invoices.length === 0) {
      return { success: false, reason: 'Không tìm thấy lượt tải này trong lịch sử.' };
    }

    if (session.invoices.some(invoice =>
      !invoice.invoiceData || typeof invoice.invoiceData !== 'object' ||
      Array.isArray(invoice.invoiceData) || !Array.isArray(invoice.invoiceData.items)
    )) {
      return {
        success: false,
        reason: 'Lượt tải này được lưu trước khi có dữ liệu xuất lại. Chỉ các lượt mới mới có thể xuất lại.'
      };
    }

    const selectedTypes = Array.isArray(invoiceTypes)
      ? invoiceTypes
      : session.invoices.map(invoice => invoiceType || invoice.exportedInvoiceType || invoice.invoiceType || session.invoiceType || 'buying');
    if (selectedTypes.length !== session.invoices.length || selectedTypes.some(type => !['buying', 'selling'].includes(type))) {
      return { success: false, reason: 'Vui lòng chọn loại hóa đơn hợp lệ cho từng dòng.' };
    }

    const reviewItems = session.invoices.map((invoice, index) => {
      const invoiceData = invoice.invoiceData;
      const selectedType = selectedTypes[index];
      const templateDir = getTemplatesDir(selectedType);
      if (!fs.existsSync(templateDir)) {
        throw new Error(`Không tìm thấy thư mục mẫu MISA cho loại ${selectedType === 'selling' ? 'bán ra' : 'mua vào'}.`);
      }
      const rankings = classifyInvoice(invoiceData, selectedType);
      const best = rankings[0] || {};
      return {
        xmlPath: '',
        outputDir: invoice.sourceDir || downloadDestination || app.getPath('downloads'),
        historyReexport: true,
        invoiceNumber: invoiceData.so_hdon || invoice.invoiceNumber,
        nbanTen: invoiceData.nban_ten || '',
        nbanMst: invoiceData.nban_mst || '',
        nbanDchi: invoiceData.nban_dchi || '',
        nmuaTen: invoiceData.nmua_ten || '',
        nmuaMst: invoiceData.nmua_mst || '',
        nmuaDchi: invoiceData.nmua_dchi || '',
        ngayLap: invoiceData.ngay_lap || invoice.ngayLap || '',
        tongChuaThue: invoiceData.tong_chua_thue || 0,
        tongThue: invoiceData.tong_thue || 0,
        tongThanhToan: invoiceData.tong_thanh_toan || 0,
        items: invoiceData.items || [],
        invoiceData,
        template: best.file,
        templateName: best.name || best.file,
        score: best.score !== undefined ? best.score : 80,
        reasons: best.reasons || [],
        invoiceType: selectedType,
        templateDir
      };
    });

    return { success: true, sessionId: session.id, reviewItems };
  } catch (error) {
    console.error('Lỗi chuẩn bị xuất lại từ lịch sử:', error);
    return { success: false, reason: error.message };
  }
});

ipcMain.handle('export-excel-batch', async (event, items) => {
  if (!items || items.length === 0) return [];

  const os = require('os');

  // QUAN TRỌNG: Nhóm các hóa đơn có cùng file Excel ĐÍCH lại với nhau
  // (cùng template + cùng tháng + cùng thư mục) để mỗi file chỉ do DUY NHẤT
  // một worker xử lý. Trước đây các worker ghi song song vào cùng một file .xls
  // gây race condition → file bị hỏng/ghi đè → sau khi export không có dữ liệu.
  const groups = new Map();
  for (const item of items) {
    const period = (item.ngayLap || '').substring(0, 7); // YYYY-MM
    const outputDir = item.outputDir || (item.xmlPath ? path.dirname(item.xmlPath) : downloadDestination);
    const destKey = path.join(outputDir, period, item.template || '').toLowerCase();
    if (!groups.has(destKey)) groups.set(destKey, []);
    groups.get(destKey).push(item);
  }
  const groupList = Array.from(groups.values());

  // Số worker tối đa bằng số nhóm — mỗi worker nhận nguyên cụm các nhóm riêng biệt,
  // không bao giờ có 2 worker cùng ghi vào 1 file đích.
  const desiredWorkers = Math.max(1, Math.min(os.cpus().length || 4, Math.ceil(groupList.length)));
  const workersCount = Math.min(desiredWorkers, groupList.length);

  const totalItems = items.length;
  let totalCompleted = 0;
  let lastReportTime = 0;

  const reportProgress = () => {
    const now = Date.now();
    // Throttle UI updates to every 100ms or when finished
    if (now - lastReportTime > 100 || totalCompleted === totalItems) {
      event.sender.send('export-excel-progress', { completed: totalCompleted, total: totalItems });
      lastReportTime = now;
    }
  };

  const workerPromises = [];
  let allResults = [];

  // Phân phối từng NHÓM nguyên vẹn cho worker (round-robin theo nhóm)
  for (let i = 0; i < workersCount; i++) {
    const workerGroups = groupList.filter((_, gIdx) => gIdx % workersCount === i);
    if (workerGroups.length === 0) continue;
    const chunk = workerGroups.flat();

    workerPromises.push(new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'worker_excel.js'), {
        workerData: { items: chunk, activeMst }
      });

      worker.on('message', (msg) => {
        if (msg.type === 'item_done') {
          totalCompleted++;
          reportProgress();
        } else if (msg.type === 'done') {
          resolve(msg.data);
        }
      });

      worker.on('error', reject);
      worker.on('exit', (code) => {
        if (code !== 0) reject(new Error(`Worker stopped with exit code ${code}`));
      });
    }));
  }

  const resultsArray = await Promise.all(workerPromises);
  resultsArray.forEach(res => {
    allResults = allResults.concat(res);
  });

  return allResults.map(result => ({
    ...result,
    dirPath: result.outputPath ? path.dirname(result.outputPath) : undefined
  }));
});



// Cache widget icon in memory to avoid re-reading a 414KB PNG on every renderer request
let cachedWidgetIconBase64 = undefined; // undefined = not yet loaded
ipcMain.handle('get-widget-icon', async () => {
  if (cachedWidgetIconBase64 !== undefined) return cachedWidgetIconBase64;
  try {
    const iconPath = path.join(__dirname, 'widget_icon.png');
    const data = await fsPromises.readFile(iconPath);
    cachedWidgetIconBase64 = `data:image/png;base64,${data.toString('base64')}`;
    return cachedWidgetIconBase64;
  } catch (e) {
    cachedWidgetIconBase64 = null;
    return null;
  }
});

// === Auto-Update IPC Handlers ===
ipcMain.handle('check-for-update', async () => {
  try {
    const result = await autoUpdater.checkForUpdates();
    return { success: true, version: result?.updateInfo?.version };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('download-update', async () => {
  try {
    await autoUpdater.downloadUpdate();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('install-update', () => {
  autoUpdater.quitAndInstall(false, true);
});

ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

// === Account Management IPC Handlers ===
ipcMain.handle('get-accounts', async () => {
  const accounts = await loadAccounts();
  return accounts.map(acc => {
    let password = '';
    try {
      if (acc.encryptedPassword && safeStorage.isEncryptionAvailable()) {
        const buffer = Buffer.from(acc.encryptedPassword, 'base64');
        password = safeStorage.decryptString(buffer);
      }
    } catch (e) {
      console.error('Lỗi giải mã mật khẩu:', e);
    }
    return { id: acc.id, mst: acc.mst, name: acc.name, password: password };
  });
});

ipcMain.handle('save-account', async (event, account) => {
  const accounts = await loadAccounts();
  let encryptedPassword = '';
  try {
    if (account.password && safeStorage.isEncryptionAvailable()) {
      const buffer = safeStorage.encryptString(account.password);
      encryptedPassword = buffer.toString('base64');
    }
  } catch (e) {
    console.error('Lỗi mã hóa mật khẩu:', e);
  }

  const existingIndex = accounts.findIndex(a => a.id === account.id);
  const accData = {
    id: account.id || Date.now().toString(),
    mst: account.mst,
    name: account.name,
    encryptedPassword: encryptedPassword
  };

  if (existingIndex >= 0) {
    accounts[existingIndex] = accData;
  } else {
    accounts.push(accData);
  }

  await saveAccountsData(accounts);
  return { success: true, id: accData.id };
});

ipcMain.handle('delete-account', async (event, id) => {
  let accounts = await loadAccounts();
  accounts = accounts.filter(a => a.id !== id);
  await saveAccountsData(accounts);
  return { success: true };
});

ipcMain.handle('import-excel-accounts', async () => {
  try {
    const result = await dialog.showOpenDialog(batchDownloadWindow, {
      title: 'Chọn file Excel chứa tài khoản',
      filters: [{ name: 'Excel Files', extensions: ['xlsx', 'xls', 'csv'] }],
      properties: ['openFile']
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, reason: 'canceled' };
    }

    const filePath = result.filePaths[0];
    const xlsx = require('xlsx'); // loaded on demand (import path only)
    const workbook = xlsx.readFile(filePath);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    // Chuyển sheet thành mảng 2 chiều (array of arrays)
    const data = xlsx.utils.sheet_to_json(worksheet, { header: 1 });

    const accounts = await loadAccounts();
    let importedCount = 0;
    const mstRegex = /^\d{10}(-\d{3})?$/; // compiled once per import session

    // Quét tìm dòng tiêu đề (header) nếu có trong 5 dòng đầu
    let headerRowIdx = -1;
    let headerMstIdx = -1;
    let headerNameIdx = -1;
    let headerPwdIdx = -1;

    const mstKeywords = ['mã số thuế', 'mst', 'mã thuế', 'tên đăng nhập', 'tendangnhap', 'username', 'tai khoan', 'tài khoản'];
    const nameKeywords = ['tên công ty', 'ten cong ty', 'tên doanh nghiệp', 'ten doanh nghiep', 'tên đơn vị', 'ten don vi', 'tên công ty/đơn vị', 'tên cty', 'ten cty', 'tên', 'name', 'company'];
    const pwdKeywords = ['mật khẩu', 'mat khau', 'password', 'pass', 'mk'];

    for (let r = 0; r < Math.min(data.length, 5); r++) {
      const row = data[r];
      if (!Array.isArray(row)) continue;

      let foundMst = -1;
      let foundName = -1;
      let foundPwd = -1;

      for (let c = 0; c < row.length; c++) {
        if (!row[c]) continue;
        const text = String(row[c]).trim().toLowerCase();
        if (foundMst === -1 && mstKeywords.some(k => text === k || text.includes(k))) {
          foundMst = c;
        } else if (foundName === -1 && nameKeywords.some(k => text === k || text.includes(k))) {
          foundName = c;
        } else if (foundPwd === -1 && pwdKeywords.some(k => text === k || text.includes(k))) {
          foundPwd = c;
        }
      }

      if (foundMst !== -1 || (foundName !== -1 && foundPwd !== -1)) {
        headerRowIdx = r;
        headerMstIdx = foundMst;
        headerNameIdx = foundName;
        headerPwdIdx = foundPwd;
        break;
      }
    }

    const startRowIdx = headerRowIdx >= 0 ? headerRowIdx + 1 : 0;

    for (let r = startRowIdx; r < data.length; r++) {
      const row = data[r];
      if (!Array.isArray(row)) continue;

      let mst = '';
      let name = '';
      let password = '';

      if (headerRowIdx >= 0 && headerMstIdx >= 0) {
        let cellVal = String(row[headerMstIdx] || '').trim();
        let cleanMst = cellVal.replace(/-QL$/i, '').trim();
        if (mstRegex.test(cleanMst)) {
          mst = cleanMst;
          name = headerNameIdx >= 0 ? String(row[headerNameIdx] || '').trim() : '';
          password = headerPwdIdx >= 0 ? String(row[headerPwdIdx] || '').trim() : '';

          if (!password) {
            for (let i = row.length - 1; i > headerMstIdx; i--) {
              if (row[i] && String(row[i]).trim() !== '' && i !== headerNameIdx) {
                password = String(row[i]).trim();
                break;
              }
            }
          }
        }
      }

      // Nếu không khớp với header scan, dùng thuật toán regex để tự nhận diện
      if (!mst) {
        let mstIndex = -1;
        let cleanMst = '';
        for (let i = 0; i < row.length; i++) {
          if (!row[i]) continue;
          let cellVal = String(row[i]).trim();
          let potentialMst = cellVal.replace(/-QL$/i, '').trim();

          if (mstRegex.test(potentialMst)) {
            mstIndex = i;
            cleanMst = potentialMst;
            break;
          }
        }

        if (mstIndex !== -1) {
          mst = cleanMst;
          for (let i = row.length - 1; i > mstIndex; i--) {
            if (row[i] && String(row[i]).trim() !== '') {
              password = String(row[i]).trim();
              break;
            }
          }
          name = mstIndex > 0 ? String(row[mstIndex - 1] || '').trim() : '';
        }
      }

      if (mst && password) {
        let encryptedPassword = '';
        if (safeStorage.isEncryptionAvailable()) {
          const buffer = safeStorage.encryptString(password);
          encryptedPassword = buffer.toString('base64');
        }

        const existingIndex = accounts.findIndex(a => a.mst === mst);
        const accData = {
          id: existingIndex >= 0 ? accounts[existingIndex].id : Date.now().toString() + Math.random(),
          mst,
          name,
          encryptedPassword
        };

        if (existingIndex >= 0) {
          accounts[existingIndex] = accData;
        } else {
          accounts.push(accData);
        }
        importedCount++;
      }
    }

    await saveAccountsData(accounts);
    return { success: true, count: importedCount };

  } catch (error) {
    console.error('Lỗi import Excel:', error);
    return { success: false, reason: error.message };
  }
});

// === Per-Account Folder Organization IPC ===
ipcMain.handle('set-active-mst', (event, mst) => {
  activeMst = mst || null;
  return { success: true };
});

ipcMain.handle('set-organize-folders', (event, enabled) => {
  organizeFoldersByMst = enabled;
  saveSetting('organizeFoldersByMst', enabled);
});



ipcMain.handle('get-organize-folders', () => organizeFoldersByMst);

ipcMain.handle('solve-captcha-svg', (event, svg) => {
  if (!batchDownloadWindow || batchDownloadWindow.isDestroyed() || event.sender !== batchDownloadWindow.webContents) {
    throw new Error('Không thể xử lý CAPTCHA từ cửa sổ này.');
  }
  if (typeof svg !== 'string' || svg.length > 100000 || !svg.includes('<svg')) {
    throw new Error('Dữ liệu SVG CAPTCHA không hợp lệ.');
  }
  return solveSvgCaptcha(svg);
});

ipcMain.handle('delete-xml-batch', async (event, items) => {
  if (!Array.isArray(items)) return { success: false };

  // Tập hợp các thư mục chứa XML đã xóa để dọn thư mục trống sau đó
  const dirsToClean = new Set();

  for (const item of items) {
    try {
      const xmlPath = typeof item === 'string' ? item : (item && item.xmlPath);
      if (xmlPath && fs.existsSync(xmlPath)) {
        dirsToClean.add(path.dirname(xmlPath));
        fs.unlinkSync(xmlPath);
      }
    } catch (e) {
      console.error('Lỗi xóa XML:', e);
    }
  }

  // Dọn các thư mục trống (thư mục tháng YYYY-MM, và thư mục cha theo MST nếu rỗng)
  for (const dir of dirsToClean) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
        // Tiếp tục dọn thư mục cha nếu cũng rỗng (vd: thư mục MST)
        const parent = path.dirname(dir);
        if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
          fs.rmdirSync(parent);
        }
      }
    } catch (e) {
      // Bỏ qua nếu không thể xóa (thư mục không rỗng hoặc đang được dùng)
    }
  }

  return { success: true };
});

// === Export Accounts to Excel ===
ipcMain.handle('export-accounts-excel', async () => {
  try {
    const accounts = await loadAccounts();
    if (accounts.length === 0) {
      return { success: false, reason: 'Không có tài khoản nào để xuất' };
    }

    const result = await dialog.showSaveDialog(batchDownloadWindow, {
      title: 'Xuất danh sách tài khoản',
      defaultPath: path.join(app.getPath('downloads'), 'accounts_export.xlsx'),
      filters: [{ name: 'Excel Files', extensions: ['xlsx'] }]
    });

    if (result.canceled) {
      return { success: false, reason: 'canceled' };
    }

    const xlsx = require('xlsx');
    const exportData = accounts.map((acc, index) => {
      let password = '';
      try {
        if (acc.encryptedPassword && safeStorage.isEncryptionAvailable()) {
          const buffer = Buffer.from(acc.encryptedPassword, 'base64');
          password = safeStorage.decryptString(buffer);
        }
      } catch (e) { /* skip */ }
      return {
        'STT': index + 1,
        'Mã số thuế': acc.mst,
        'Tên công ty': acc.name || '',
        'Mật khẩu': password
      };
    });

    const ws = xlsx.utils.json_to_sheet(exportData);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'Tài khoản');
    xlsx.writeFile(wb, result.filePath);

    return { success: true, filePath: result.filePath, dirPath: path.dirname(result.filePath) };
  } catch (error) {
    console.error('Lỗi xuất Excel:', error);
    return { success: false, reason: error.message };
  }
});

// === Download Account Template Excel ===
ipcMain.handle('download-account-template', async () => {
  try {
    const result = await dialog.showSaveDialog(batchDownloadWindow, {
      title: 'Tải mẫu Excel nhập tài khoản',
      defaultPath: path.join(app.getPath('downloads'), 'Mau_nhap_tai_khoan.xlsx'),
      filters: [{ name: 'Excel Files', extensions: ['xlsx'] }]
    });

    if (result.canceled || !result.filePath) {
      return { success: false, reason: 'canceled' };
    }

    const xlsx = require('xlsx');
    const templateData = [
      {
        'STT': 1,
        'Mã số thuế': '0101234567',
        'Tên công ty': 'Công ty TNHH Mẫu A',
        'Mật khẩu': 'MatKhau123@'
      },
      {
        'STT': 2,
        'Mã số thuế': '0312345678',
        'Tên công ty': 'Công ty Cổ phần Mẫu B',
        'Mật khẩu': 'MatKhau456#'
      }
    ];

    const ws = xlsx.utils.json_to_sheet(templateData, { header: ['STT', 'Mã số thuế', 'Tên công ty', 'Mật khẩu'] });

    ws['!cols'] = [
      { wch: 6 },  // STT
      { wch: 18 }, // Mã số thuế
      { wch: 35 }, // Tên công ty
      { wch: 20 }  // Mật khẩu
    ];

    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'MauNhapTaiKhoan');
    xlsx.writeFile(wb, result.filePath);

    return { success: true, filePath: result.filePath, dirPath: path.dirname(result.filePath) };
  } catch (error) {
    console.error('Lỗi tải mẫu Excel:', error);
    return { success: false, reason: error.message };
  }
});

