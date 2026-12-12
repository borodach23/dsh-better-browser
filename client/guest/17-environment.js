  /* ---------------- geolocation ---------------- */

  /** Own properties on objects with the real prototypes: instanceof works, the engine's getters are never hit. */
  function geoPosition() {
    const geo = state.geo
    const values = { latitude: geo.latitude, longitude: geo.longitude, accuracy: geo.accuracy, altitude: null, altitudeAccuracy: null, heading: null, speed: null }
    const coords = Object.create(typeof GeolocationCoordinates === 'function' ? GeolocationCoordinates.prototype : Object.prototype)
    for (const [key, value] of Object.entries(values)) Object.defineProperty(coords, key, { value, enumerable: true })
    Object.defineProperty(coords, 'toJSON', { value: () => ({ ...values }) })
    const timestamp = Date.now()
    const position = Object.create(typeof GeolocationPosition === 'function' ? GeolocationPosition.prototype : Object.prototype)
    Object.defineProperty(position, 'coords', { value: coords, enumerable: true })
    Object.defineProperty(position, 'timestamp', { value: timestamp, enumerable: true })
    Object.defineProperty(position, 'toJSON', { value: () => ({ coords: { ...values }, timestamp }) })
    return position
  }

  /**
   * DSH refuses every permission of the browser's pages, so a DevTools position override would still
   * end in "permission denied"; while the agent sets a position, the page's own API answers instead.
   */
  function installGeo() {
    if (state.geoWatches) return
    state.geoWatches = new Map()
    const deliver = (success) => { if (typeof success === 'function') setTimeout(() => { if (state.geo) success(geoPosition()) }, 0) }
    const geolocation = navigator.geolocation
    const proto = geolocation ? Object.getPrototypeOf(geolocation) : null
    if (proto) {
      const real = { current: proto.getCurrentPosition, watch: proto.watchPosition, clear: proto.clearWatch }
      let seq = 0
      try {
        proto.getCurrentPosition = function getCurrentPosition(success, error, options) {
          if (!state.geo) return real.current.call(this, success, error, options)
          deliver(success)
          return undefined
        }
        proto.watchPosition = function watchPosition(success, error, options) {
          if (!state.geo) return real.watch.call(this, success, error, options)
          seq += 1
          const id = 1_000_000 + seq
          state.geoWatches.set(id, success)
          deliver(success)
          return id
        }
        proto.clearWatch = function clearWatch(id) {
          if (state.geoWatches.delete(id)) return undefined
          return real.clear.call(this, id)
        }
      } catch (_) { /* a frozen prototype keeps the real geolocation */ }
    }
    installPermissionQuery()
  }

  /* ---------------- permissions ---------------- */

  const PERMISSION_KEYS = ['notifications', 'camera', 'microphone', 'clipboard']
  const PERMISSION_STATES = ['granted', 'denied', 'prompt']

  /** The emulated answer to a permission the page asks about, or undefined for the browser's own. */
  function permissionAnswer(name) {
    if (name === 'geolocation') return state.geo ? 'granted' : undefined
    const states = state.perms ? state.perms.states : null
    if (!states) return undefined
    const key = name === 'clipboard-read' || name === 'clipboard-write' ? 'clipboard' : name === 'push' ? 'notifications' : name
    return Object.prototype.hasOwnProperty.call(states, key) ? states[key] : undefined
  }

  function permissionStatus(name, value) {
    const status = new EventTarget()
    if (typeof PermissionStatus === 'function') Object.setPrototypeOf(status, PermissionStatus.prototype)
    Object.defineProperty(status, 'state', { value, enumerable: true })
    Object.defineProperty(status, 'name', { value: name, enumerable: true })
    Object.defineProperty(status, 'onchange', { value: null, writable: true, enumerable: true })
    return status
  }

  function installPermissionQuery() {
    if (state.permissionQuery) return
    state.permissionQuery = true
    const permissions = navigator.permissions
    const proto = permissions ? Object.getPrototypeOf(permissions) : null
    if (!proto || typeof proto.query !== 'function') return
    const realQuery = proto.query
    try {
      proto.query = function query(descriptor) {
        const name = descriptor && typeof descriptor.name === 'string' ? descriptor.name : ''
        const answer = permissionAnswer(name)
        if (answer === undefined) return realQuery.call(this, descriptor)
        return Promise.resolve(permissionStatus(name, answer))
      }
    } catch (_) { /* the page keeps the real answers */ }
  }

  const refusal = (answer, what) => {
    report('permission', { kind: 'denied', what, state: answer })
    return new DOMException(answer === 'prompt' ? 'Permission dismissed' : 'Permission denied', 'NotAllowedError')
  }

  /** Notification for the page while notifications are emulated: it shows nothing; the agent sees it in the console. */
  function emulatedNotificationClass() {
    const fire = (target, type) => {
      const event = new Event(type)
      const handler = target[`on${type}`]
      if (typeof handler === 'function') {
        try { handler.call(target, event) } catch (error) { setTimeout(() => { throw error }, 0) }
      }
      target.dispatchEvent(event)
    }
    class Notification extends EventTarget {
      constructor(title, options) {
        super()
        if (arguments.length === 0) throw new TypeError("Failed to construct 'Notification': 1 argument required, but only 0 present.")
        const opts = options && typeof options === 'object' ? options : {}
        const fields = { title: String(title), body: String(opts.body ?? ''), tag: String(opts.tag ?? ''), icon: String(opts.icon ?? ''), badge: String(opts.badge ?? ''), image: String(opts.image ?? ''), lang: String(opts.lang ?? ''), dir: String(opts.dir || 'auto'), data: opts.data ?? null, requireInteraction: Boolean(opts.requireInteraction), silent: opts.silent ?? null, renotify: Boolean(opts.renotify), timestamp: Number(opts.timestamp) || Date.now(), actions: [] }
        for (const [key, value] of Object.entries(fields)) Object.defineProperty(this, key, { value, enumerable: true })
        for (const name of ['onclick', 'onshow', 'onerror', 'onclose']) this[name] = null
        const shown = permissionAnswer('notifications') === 'granted'
        setTimeout(() => {
          if (shown) report('permission', { kind: 'notification', title: fields.title, body: fields.body })
          else report('permission', { kind: 'denied', what: 'a notification', state: permissionAnswer('notifications') })
          fire(this, shown ? 'show' : 'error')
        }, 0)
      }

      close() { setTimeout(() => fire(this, 'close'), 0) }

      static get permission() {
        const answer = permissionAnswer('notifications')
        return answer === 'granted' || answer === 'denied' ? answer : 'default'
      }

      static get maxActions() { return 2 }

      static requestPermission(callback) {
        const answer = permissionAnswer('notifications')
        const value = answer === 'granted' || answer === 'denied' ? answer : 'default'
        if (value !== 'granted') report('permission', { kind: 'denied', what: 'notifications', state: answer })
        if (typeof callback === 'function') setTimeout(() => callback(value), 0)
        return Promise.resolve(value)
      }
    }
    return Notification
  }

  /** A camera picture (a moving bar and the time on a canvas) and a quiet tone, for a granted getUserMedia. */
  function syntheticStream(video, audio, constraints) {
    const tracks = []
    const relabel = (track, label, kind, stop) => {
      const trackSettings = track.getSettings.bind(track)
      const realStop = track.stop.bind(track)
      Object.defineProperty(track, 'label', { value: label, enumerable: true })
      Object.defineProperty(track, 'getSettings', { value: () => ({ ...trackSettings(), deviceId: `dsh-synthetic-${kind}`, groupId: 'dsh-synthetic' }) })
      Object.defineProperty(track, 'stop', { value: () => { stop(); realStop() } })
      tracks.push(track)
    }
    if (video) {
      const want = constraints.video && typeof constraints.video === 'object' ? constraints.video : {}
      const size = (value, fallback) => {
        const n = typeof value === 'number' ? value : value && (value.exact || value.ideal || value.max || value.min)
        return Number.isFinite(n) && n >= 16 && n <= 1920 ? Math.round(n) : fallback
      }
      const canvas = document.createElement('canvas')
      canvas.width = size(want.width, 640)
      canvas.height = size(want.height, 480)
      const context = canvas.getContext('2d')
      let frame = 0
      const draw = () => {
        frame += 1
        const { width, height } = canvas
        context.fillStyle = '#1e293b'
        context.fillRect(0, 0, width, height)
        context.fillStyle = '#38bdf8'
        context.fillRect((frame * 8) % width, 0, Math.max(8, width / 16), height)
        context.fillStyle = '#ffffff'
        context.font = `${Math.max(12, Math.round(height / 16))}px sans-serif`
        context.fillText('DSH synthetic camera', 16, Math.max(24, height / 8))
        context.fillText(new Date().toISOString().slice(11, 19), 16, Math.max(48, height / 4))
      }
      draw()
      const timer = setInterval(draw, 100)
      const stream = canvas.captureStream(10)
      relabel(stream.getVideoTracks()[0], 'DSH synthetic camera', 'camera', () => clearInterval(timer))
    }
    if (audio) {
      const Context = window.AudioContext || window.webkitAudioContext
      const context = new Context()
      const oscillator = context.createOscillator()
      oscillator.frequency.value = 440
      const gain = context.createGain()
      gain.gain.value = 0.05
      const destination = context.createMediaStreamDestination()
      oscillator.connect(gain).connect(destination)
      oscillator.start()
      relabel(destination.stream.getAudioTracks()[0], 'DSH synthetic microphone', 'microphone', () => {
        try { oscillator.stop() } catch (_) { /* stopped */ }
        context.close().catch(() => {})
      })
    }
    return new MediaStream(tracks)
  }

  function installPermissions() {
    if (state.permissionsInstalled) return
    state.permissionsInstalled = true
    installPermissionQuery()
    state.notification = { real: typeof window.Notification === 'function' ? window.Notification : undefined, emulated: emulatedNotificationClass() }
    try {
      const proto = typeof ServiceWorkerRegistration === 'function' ? ServiceWorkerRegistration.prototype : null
      if (proto && typeof proto.showNotification === 'function') {
        const realShow = proto.showNotification
        proto.showNotification = function showNotification(title, options) {
          const answer = permissionAnswer('notifications')
          if (answer === undefined) return realShow.apply(this, arguments)
          if (answer !== 'granted') {
            report('permission', { kind: 'denied', what: 'a notification', state: answer })
            return Promise.reject(new TypeError('No notification permission has been granted for this origin.'))
          }
          report('permission', { kind: 'notification', title: String(title), body: String((options && options.body) || '') })
          return Promise.resolve()
        }
      }
    } catch (_) { /* service worker notifications stay as they are */ }
    try {
      const media = navigator.mediaDevices
      const proto = media ? Object.getPrototypeOf(media) : null
      if (proto && typeof proto.getUserMedia === 'function') {
        const realGet = proto.getUserMedia
        const realDevices = proto.enumerateDevices
        proto.getUserMedia = function getUserMedia(constraints) {
          const wanted = constraints && typeof constraints === 'object' ? constraints : {}
          const video = Boolean(wanted.video)
          const audio = Boolean(wanted.audio)
          const camera = permissionAnswer('camera')
          const microphone = permissionAnswer('microphone')
          if (camera === undefined && microphone === undefined) return realGet.call(this, constraints)
          if (!video && !audio) return Promise.reject(new TypeError("Failed to execute 'getUserMedia' on 'MediaDevices': At least one of audio and video must be requested"))
          // with the camera or the microphone emulated, the other one answers as blocked unless it is set too
          const answers = [video ? camera || 'denied' : 'granted', audio ? microphone || 'denied' : 'granted']
          if (answers.some(answer => answer !== 'granted')) {
            const what = [answers[0] !== 'granted' ? 'the camera' : '', answers[1] !== 'granted' ? 'the microphone' : ''].filter(Boolean).join(' and ')
            return Promise.reject(refusal(answers.includes('prompt') ? 'prompt' : 'denied', what))
          }
          try {
            const stream = syntheticStream(video, audio, wanted)
            report('permission', { kind: 'media', video, audio })
            return Promise.resolve(stream)
          } catch (error) {
            return Promise.reject(new DOMException(`the synthetic stream could not start (${String((error && error.message) || error)})`, 'NotReadableError'))
          }
        }
        if (typeof realDevices === 'function') {
          proto.enumerateDevices = function enumerateDevices() {
            const camera = permissionAnswer('camera')
            const microphone = permissionAnswer('microphone')
            if (camera === undefined && microphone === undefined) return realDevices.call(this)
            const device = (kind, label, answer) => ({ deviceId: answer === 'granted' ? `dsh-synthetic-${kind}` : '', kind, label: answer === 'granted' ? label : '', groupId: answer === 'granted' ? 'dsh-synthetic' : '', toJSON() { return { deviceId: this.deviceId, kind: this.kind, label: this.label, groupId: this.groupId } } })
            return realDevices.call(this).catch(() => []).then(devices => [
              ...(camera !== undefined ? [device('videoinput', 'DSH synthetic camera', camera)] : []),
              ...(microphone !== undefined ? [device('audioinput', 'DSH synthetic microphone', microphone)] : []),
              ...devices.filter(item => !(camera !== undefined && item.kind === 'videoinput') && !(microphone !== undefined && item.kind === 'audioinput')),
            ])
          }
        }
      }
    } catch (_) { /* the page keeps the browser's media devices */ }
    installClipboard()
  }

  /** navigator.clipboard and copy, cut and paste read and write the emulated clipboard instead of the user's. */
  function installClipboard() {
    const store = (text, how) => {
      if (!state.perms) return
      state.perms.clipboard = String(text)
      report('permission', { kind: 'clipboard', text: clip(String(text), 10_000), how })
    }
    try {
      const clipboard = navigator.clipboard
      const proto = clipboard ? Object.getPrototypeOf(clipboard) : null
      if (proto) {
        const real = { readText: proto.readText, writeText: proto.writeText, read: proto.read, write: proto.write }
        const emulated = (method, self, args) => {
          const answer = permissionAnswer('clipboard')
          if (answer === undefined) return real[method] ? real[method].apply(self, args) : Promise.reject(new TypeError('not supported'))
          if (answer !== 'granted') return Promise.reject(refusal(answer, 'the clipboard'))
          return undefined
        }
        proto.readText = function readText() {
          return emulated('readText', this, arguments) || Promise.resolve(state.perms.clipboard || '')
        }
        proto.writeText = function writeText(text) {
          const refused = emulated('writeText', this, arguments)
          if (refused) return refused
          store(text, 'write')
          return Promise.resolve()
        }
        proto.read = function read() {
          const refused = emulated('read', this, arguments)
          if (refused) return refused
          const text = state.perms.clipboard || ''
          return Promise.resolve(typeof ClipboardItem === 'function' ? [new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }) })] : [])
        }
        proto.write = function write(items) {
          const refused = emulated('write', this, arguments)
          if (refused) return refused
          const item = Array.isArray(items) ? items.find(entry => entry && Array.isArray(entry.types) && entry.types.includes('text/plain')) : undefined
          if (!item) {
            store('', 'write')
            return Promise.resolve()
          }
          return Promise.resolve(item.getType('text/plain')).then(blob => (typeof blob === 'string' ? blob : blob.text())).then((text) => { store(text, 'write') })
        }
      }
    } catch (_) { /* the page keeps the browser's clipboard */ }
    const copied = (event) => {
      if (!event.isTrusted || permissionAnswer('clipboard') !== 'granted') return
      let text = ''
      try {
        text = event.defaultPrevented && event.clipboardData ? event.clipboardData.getData('text/plain') : String(getSelection() || '')
      } catch (_) { text = '' }
      if (text) store(text, 'copy')
    }
    window.addEventListener('copy', copied)
    window.addEventListener('cut', copied)
    window.addEventListener('paste', (event) => {
      // a real paste would bring the user's own clipboard into the page: the page gets the emulated one
      if (!event.isTrusted || permissionAnswer('clipboard') === undefined) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (permissionAnswer('clipboard') !== 'granted') return
      const text = state.perms.clipboard || ''
      const target = event.target && event.target.nodeType === 1 ? event.target : document.activeElement
      let data
      try {
        data = new DataTransfer()
        data.setData('text/plain', text)
      } catch (_) { data = null }
      let paste
      try { paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data }) } catch (_) { paste = null }
      if (paste && target && !target.dispatchEvent(paste)) return
      try { document.execCommand('insertText', false, text) } catch (_) { /* not editable */ }
    }, true)
  }

  /** How the page's permission requests are answered (granted, denied, prompt) and what the emulated clipboard holds. */
  function permSet(options) {
    const input = options && options.states && typeof options.states === 'object' ? options.states : {}
    const states = {}
    for (const key of PERMISSION_KEYS) if (PERMISSION_STATES.includes(input[key])) states[key] = input[key]
    const clipboard = options && typeof options.clipboard === 'string' ? options.clipboard : undefined
    if (clipboard !== undefined && states.clipboard === undefined) states.clipboard = 'granted'
    state.perms = Object.keys(states).length > 0 ? { states, clipboard: clipboard ?? '' } : null
    installPermissions()
    const notification = state.notification
    try {
      const want = permissionAnswer('notifications') !== undefined
      if (want && window.Notification !== notification.emulated) window.Notification = notification.emulated
      else if (!want && notification.real && window.Notification === notification.emulated) window.Notification = notification.real
    } catch (_) { /* the page keeps its Notification */ }
    return { states, clipboard: state.perms ? [...state.perms.clipboard].length : 0 }
  }

  function geoSet(options) {
    const geo = options.geo
    state.geo = geo && Number.isFinite(geo.latitude) && Number.isFinite(geo.longitude)
      ? { latitude: geo.latitude, longitude: geo.longitude, accuracy: Number.isFinite(geo.accuracy) ? geo.accuracy : 50 }
      : undefined
    installGeo()
    if (state.geo) {
      for (const success of state.geoWatches.values()) setTimeout(() => { if (state.geo) success(geoPosition()) }, 0)
    }
    return { geo: state.geo || null }
  }

  /** Browser shortcuts typed while focus is inside the page; the embedder never sees those keys. */
  function installShortcuts() {
    try {
      window.addEventListener('keydown', (event) => {
        if (!event.isTrusted || event.repeat) return
        const primary = event.ctrlKey || event.metaKey
        if (!primary || event.altKey) return
        let action = ''
        if (event.shiftKey && event.code === 'KeyC') action = 'pick'
        else if (event.shiftKey && event.code === 'KeyS') action = 'region'
        else if (!event.shiftKey && event.code === 'KeyF') action = 'find'
        else if (!event.shiftKey && event.code === 'KeyL') action = 'address'
        if (!action) return
        event.preventDefault()
        event.stopImmediatePropagation()
        report('key', { action })
      }, true)
    } catch (_) { /* best effort */ }
  }

  function probeArm() {
    state.probe = { down: false, up: false, click: false, key: false, foreignFrame: false }
    probeFrames(window, 0)
    return true
  }

  function probeRead() {
    const probe = state.probe
    state.probe = null
    if (!probe) return null
    return { down: probe.down, up: probe.up, click: probe.click, key: probe.key, foreignFrame: probe.foreignFrame, blindFocus: isForeignFrame(deepActiveElement()) }
  }

  function html5Drag(options) {
    const source = resolve({ ref: options.startRef, selector: options.startSelector })
    const target = resolve({ ref: options.endRef, selector: options.endSelector })
    const transfer = new DataTransfer()
    const box = boxOf(target)
    const point = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
    const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, ...point }))
    fire(source, 'dragstart')
    fire(source, 'drag')
    fire(target, 'dragenter')
    fire(target, 'dragover')
    fire(target, 'drop')
    fire(source, 'dragend')
    return { from: describe(source), to: describe(target) }
  }

  function blobSeed(options) {
    state.blobs.set(String(options.id), [])
    return true
  }

  function bytesOf(base64) {
    if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64)
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  }

  function base64Of(bytes) {
    if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
    let binary = ''
    for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(at, at + 0x8000))
    return btoa(binary)
  }

  /** Each piece becomes a Blob, so the browser keeps the bytes, not the page's script memory. */
  async function blobChunk(options) {
    const parts = state.blobs.get(String(options.id))
    if (!parts) throw coded('UPLOAD_FAILED', 'upload buffer missing')
    const part = new Blob([bytesOf(String(options.chunk))])
    parts.push(part)
    // A Blob the browser has no room for is created anyway and only fails when read.
    try {
      if (part.size > 0) await part.slice(part.size - 1).arrayBuffer()
    } catch (_) {
      state.blobs.delete(String(options.id))
      throw coded('UPLOAD_FAILED', 'the browser tab has no memory left for the files (a tab of DSH keeps them in memory, about 2 GB in all); attach fewer or smaller files at a time')
    }
    return parts.length
  }

  function blobDrop(options) {
    state.blobs.delete(String(options.id))
    return true
  }

  function attachFiles(options) {
    const files = (options.files || []).map((file) => {
      const parts = state.blobs.get(String(file.id))
      if (!parts) throw coded('UPLOAD_FAILED', `upload buffer for ${file.name} is missing`)
      state.blobs.delete(String(file.id))
      const made = new File(parts, file.name, { type: file.mime || 'application/octet-stream', lastModified: Date.now() })
      if (Number.isFinite(file.size) && made.size !== file.size) throw coded('UPLOAD_FAILED', `${file.name} arrived incomplete (${made.size} of ${file.size} bytes)`)
      return made
    })
    let target = options.ref || options.selector ? resolve(options) : null
    let input = target && target.localName === 'input' && target.type === 'file' ? target : null
    if (!input) {
      const scope = target || document
      const inputs = [...scope.querySelectorAll('input[type=file]')]
      if (inputs.length === 1 || (target && inputs.length)) input = inputs[0]
      else if (!target && inputs.length > 1) throw coded('AMBIGUOUS', `the page has ${inputs.length} file inputs; pass the ref of the one to use`)
    }
    const transfer = new DataTransfer()
    for (const file of files) transfer.items.add(file)
    if (input) {
      if (!input.multiple && files.length > 1) throw coded('INVALID_ARGS', `${describe(input)} accepts a single file`)
      const located = options.locate ? locate(input) : {}
      input.files = transfer.files
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      return { via: 'input', description: describe(input), files: files.map(file => ({ name: file.name, size: file.size })), ...located }
    }
    if (!target) throw coded('NO_FILE_INPUT', 'the page has no file input; pass the ref of the drop zone')
    const located = options.locate ? locate(target) : {}
    const box = boxOf(target)
    const point = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
    for (const type of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, ...point }))
    return { via: 'drop', description: describe(target), files: files.map(file => ({ name: file.name, size: file.size })), ...located }
  }
