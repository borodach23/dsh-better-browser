/* ---------------- trace ---------------- */

const TRACE_LIMITS = { console: 2000, navigations: 500, requests: 3000, dialogs: 200 }
/** A video stops growing past this size; the host fetches it in chunks under its body limit. */
const TRACE_VIDEO_MAX_BYTES = 96 * 1024 * 1024
const TRACE_VIDEO_FPS = 3

function traceRequest(payload) {
  return {
    method: clip(String(payload.method || 'GET'), 16),
    url: clip(String(payload.url || ''), 2000),
    type: clip(String(payload.type || ''), 16),
    ...(Number.isFinite(payload.status) ? { status: payload.status } : {}),
    ...(payload.error ? { error: clip(String(payload.error), 300) } : {}),
    ...(Number.isFinite(payload.durationMs) ? { durationMs: payload.durationMs } : {}),
    ...(payload.mocked ? { mocked: clip(String(payload.mocked), 20) } : {}),
  }
}

/** A WebM of the chat's active tab, drawn from captured frames a few times a second. */
class TraceVideo {
  constructor(session) {
    this.session = session
    this.chunks = []
    this.bytes = 0
    this.frames = 0
    this.truncated = false
    this.error = undefined
    this.busy = false
  }

  start() {
    if (typeof MediaRecorder !== 'function') {
      this.error = 'video recording is not available in this window'
      return
    }
    try {
      this.canvas = newCanvas(1280, 800)
      this.context = this.canvas.getContext('2d')
      this.context.fillStyle = '#ffffff'
      this.context.fillRect(0, 0, 1280, 800)
      this.stream = this.canvas.captureStream(0)
      const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(type => MediaRecorder.isTypeSupported(type)) || ''
      this.recorder = new MediaRecorder(this.stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 2_500_000 })
      this.recorder.ondataavailable = (event) => {
        if (!event.data || event.data.size === 0 || this.truncated) return
        this.chunks.push(event.data)
        this.bytes += event.data.size
        if (this.bytes > TRACE_VIDEO_MAX_BYTES) {
          this.truncated = true
          this.halt()
        }
      }
      this.recorder.start(1000)
      this.timer = setInterval(() => { void this.frame() }, Math.round(1000 / TRACE_VIDEO_FPS))
    } catch (error) {
      this.error = `video recording failed: ${errorMessage(error)}`
      this.halt()
      this.releaseStream()
    }
  }

  async frame() {
    if (this.busy || !this.recorder || this.recorder.state !== 'recording') return
    this.busy = true
    try {
      const tab = this.session.activeTab()
      if (!tab || !tab.element || !tab.ready) return
      const image = await tab.captureFrame()
      if (!this.stream || this.recorder.state !== 'recording') return
      const width = image.naturalWidth || image.width
      const height = image.naturalHeight || image.height
      const scale = Math.min(this.canvas.width / width, this.canvas.height / height)
      const w = width * scale
      const h = height * scale
      this.context.fillStyle = '#ffffff'
      this.context.fillRect(0, 0, this.canvas.width, this.canvas.height)
      this.context.drawImage(image, (this.canvas.width - w) / 2, (this.canvas.height - h) / 2, w, h)
      const track = this.stream.getVideoTracks()[0]
      if (track && typeof track.requestFrame === 'function') track.requestFrame()
      this.frames += 1
    } catch (_) {
      /* the window is hidden to the tray or the tab is between pages: no frame this time */
    } finally {
      this.busy = false
    }
  }

  halt() {
    clearInterval(this.timer)
    this.timer = undefined
    try { if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop() } catch (_) { /* already stopped */ }
  }

  releaseStream() {
    if (this.recorder) this.recorder.ondataavailable = null
    if (this.stream) for (const track of this.stream.getTracks()) track.stop()
    this.stream = undefined
  }

  /** Finish the file: the recorder flushes its last chunk before `stop` fires. */
  async stop() {
    clearInterval(this.timer)
    this.timer = undefined
    const recorder = this.recorder
    if (recorder && recorder.state !== 'inactive') {
      await withTimeout(new Promise((resolve) => {
        recorder.addEventListener('stop', resolve, { once: true })
        recorder.stop()
      }), 5000, 'TIMEOUT', 'the video recorder did not finish').catch(noop)
    }
    this.releaseStream()
    const type = (recorder && recorder.mimeType) || 'video/webm'
    return { blob: this.chunks.length > 0 ? new Blob(this.chunks, { type }) : undefined, frames: this.frames, truncated: this.truncated, error: this.error }
  }

  cancel() {
    this.halt()
    this.chunks = []
    this.releaseStream()
  }
}
