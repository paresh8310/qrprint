const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('qrprint', {
  getState: () => ipcRenderer.invoke('get-state'),
  saveConfig: (cfg) => ipcRenderer.invoke('save-config', cfg),
  listPrinters: () => ipcRenderer.invoke('list-printers'),
  testConnection: (cfg) => ipcRenderer.invoke('test-connection', cfg),
  refresh: () => ipcRenderer.invoke('refresh'),
  onOrders: (cb) => ipcRenderer.on('orders', (_event, list) => cb(list)),
  onLog: (cb) => ipcRenderer.on('log', (_event, line) => cb(line)),
  onStatus: (cb) => ipcRenderer.on('status', (_event, status) => cb(status)),
})
