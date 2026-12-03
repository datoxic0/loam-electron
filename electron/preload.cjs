'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args)
const subscribe = (channel) => (callback) => {
  if (typeof callback !== 'function') throw new TypeError('Listener must be a function.')
  const listener = (_event, payload) => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('loam', Object.freeze({
  appStatus: invoke('app:status'),
  saveSettings: invoke('settings:save'),
  checkProvider: invoke('provider:check'),
  listModels: invoke('provider:models'),
  inspectGguf: invoke('gguf:inspect'),
  compressFile: invoke('compression:compress'),
  decompressFile: invoke('compression:decompress'),
  chooseWorkspace: invoke('workspace:choose'),
  listSessions: invoke('session:list'),
  createSession: invoke('session:create'),
  setSessionModel: invoke('session:set-model'),
  openSession: invoke('session:open'),
  deleteSession: invoke('session:delete'),
  sendMessage: invoke('chat:send'),
  cancelResponse: invoke('chat:cancel'),
  onSessionsChanged: subscribe('sessions:changed'),
  onAssistantStart: subscribe('chat:assistant-start'),
  onUserSaved: subscribe('chat:user-saved'),
  onDelta: subscribe('chat:delta'),
  onAssistantFinish: subscribe('chat:assistant-finish'),
  onChatStatus: subscribe('chat:status'),
  onChatReplace: subscribe('chat:replace'),
  onProviderProgress: subscribe('provider:progress'),
  onToolEvent: subscribe('chat:tool'),
  onHarnessLine: subscribe('chat:harness-line'),
}))

