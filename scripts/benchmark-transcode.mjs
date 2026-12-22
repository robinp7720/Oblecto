// Fixed-quality transcodes, independent of HTTP, browser buffering and library data.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { SegmentCache } from '../src/lib/playback/cache.ts'
import { planPlayback } from '../src/lib/playback/planner.ts'
import { run } from '../src/lib/playback/process.ts'
import { SegmentEncoder } from '../src/lib/playback/SegmentEncoder.ts'
import { SegmentWindows } from '../src/lib/playback/windows.ts'

const exec = promisify(execFile)
const { values } = parseArgs({ options: {
  runs: { type: 'string', default: '3' },
  gop: { type: 'string', default: '10' },
  height: { type: 'string', default: '720' },
  threads: { type: 'string' },
  hardware: { type: 'string' },
  device: { type: 'string' },
  hdr: { type: 'boolean', default: false }
} })
const runs = Number(values.runs)
const gop = Number(values.gop)
const height = Number(values.height)
const threads = values.threads === undefined ? undefined : Number(values.threads.trim() || NaN)
assert(Number.isInteger(runs) && runs >= 1 && runs <= 30, 'Use 1–30 runs.')
assert(Number.isInteger(gop) && gop >= 1 && gop <= 24, 'Use 1–24 seconds between keyframes.')
assert([240, 360, 480, 720, 1080].includes(height), 'Choose a height on the HLS ladder.')
assert(threads === undefined || (Number.isInteger(threads) && threads >= 0 && threads <= 64),
  'Use 0 for automatic thread selection or 1–64 encoder threads.')
assert(values.hardware === undefined || ['cuda', 'vaapi'].includes(values.hardware), 'Use cuda or vaapi.')
assert(!values.device || values.hardware === 'vaapi', 'Use --device with --hardware vaapi.')
assert(!values.hardware || threads === undefined, 'Use --threads for software encoding only.')
const duration = 24
const root = await mkdtemp(path.join(os.tmpdir(), 'oblecto-transcode-'))

async function probe(file, count = false) {
  const { stdout } = await exec('ffprobe', ['-v', 'error', ...(count ? ['-count_frames'] : []), '-show_streams', '-of', 'json', file])
  return JSON.parse(stdout).streams
}

async function fixture() {
  const file = path.join(root, 'source.mkv')
  const pattern = values.hdr ? '3840x2160:rate=24,format=yuv420p10le' : '1920x1080:rate=24'
  const codec = values.hdr
    ? ['-c:v', 'libx265', '-x265-params', 'pools=4:frame-threads=2:log-level=error:scenecut=0:colorprim=9:transfer=16:colormatrix=9']
    : ['-c:v', 'libx264', '-threads', '4', '-sc_threshold', '0']
  await exec('ffmpeg', [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=' + pattern,
    '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', String(duration),
    ...codec, '-preset', 'ultrafast', '-g', String(24 * gop), '-c:a', 'aac', file
  ])
  return { path: file, container: 'mkv', duration, size: (await stat(file)).size, streams: await probe(file) }
}

async function verify(file, start) {
  const [video, audio] = await probe(file, true)
  assert.equal(video.codec_name, 'h264')
  assert.equal(video.height, height)
  assert.equal(video.pix_fmt, 'yuv420p')
  assert.equal(Number(video.nb_read_frames), 60)
  assert.equal(audio.codec_name, 'aac')
  assert(Math.abs(Number(video.start_time) - start - 2 / 30) < 0.001, 'Unexpected video timestamp at ' + start)
  assert(Math.abs(Number(video.start_time) - Number(audio.start_time)) < 0.15, 'Audio/video drift at ' + start)
  if (values.hdr) assert.equal(video.color_transfer, 'bt709')
}

async function measure(media, mode) {
  const plan = planPlayback(media, { quality: height })
  assert(plan.videoOperation === 'encode' && plan.hdr === values.hdr)
  const session = { media, plan, signal: new AbortController(), delivery: {} }
  const cache = new SegmentCache(undefined, root)
  const windows = new SegmentWindows(cache)
  const operations = []
  const leases = []
  const readyMs = []
  let jobs = 0
  let windowEnd = 0
  const encoders = new Set()
  const cpuTimes = []
  const encoder = new SegmentEncoder({
    cache,
    ffmpeg: () => 'ffmpeg',
    transcoding: () => ({ hardwareAcceleration: !!values.hardware, hardwareAccelerator: values.hardware }),
    vaapiDevice: () => values.device,
    run: async (binary, args, signal, timeout) => {
      // Preserve production errors and fallback on device failures. CPU
      // statistics from a failed attempt would be incomplete.
      if (values.hardware) {
        if (args.includes('-c:v') && !args.includes('-frames:v')) jobs++
        return run(binary, args, signal, timeout)
      }
      jobs++
      if (threads !== undefined) {
        const codec = args.indexOf('libx264')
        const flag = args.indexOf('-threads', codec)
        assert(codec > 0 && flag > codec, 'Review the changed software encoder options.')
        args[flag + 1] = String(threads)
      }
      args[args.indexOf('-loglevel') + 1] = 'info'
      const { stderr } = await exec(binary, ['-benchmark', ...args], { signal, timeout })
      const times = /bench: utime=([\d.]+)s stime=([\d.]+)s/.exec(stderr)
      assert(times, 'Missing FFmpeg benchmark statistics')
      cpuTimes.push(Number(times[1]) + Number(times[2]))
    }
  })
  const id = plan.renditions[0].id
  const count = plan.boundaries.length - 1
  try {
    await cache.root
    const start = performance.now()
    for (let n = 0; n < count; n++) {
      // One viewer consumes each segment as soon as it is published. Only one encoder runs at a time.
      const lease = mode === 'segment' || (mode === 'adaptive' && n === 0)
        ? await cache.acquire('viewer/' + n, file => encoder.segment(session, id, n, file))
        : await windows.acquire('viewer', 'viewer', n, count, session.signal.signal,
          (dir, first, end, signal) => {
            windowEnd = end
            return encoder.segment(session, id, first, dir, end, signal, true)
          },
          task => operations.push(task))
      readyMs.push(Math.round(performance.now() - start))
      leases.push(lease)
      // FFmpeg can rename the last file before it writes its CPU report. Let it exit
      // before requesting a new window, which otherwise cancels the previous producer.
      if (n + 1 === windowEnd) await operations.at(-1)
      if (session.videoEncoder) encoders.add(session.videoEncoder)
    }
    await Promise.all(operations)
    if (!values.hardware) assert.equal(cpuTimes.length, jobs, 'Incomplete FFmpeg CPU measurements')
    const cpuSeconds = cpuTimes.reduce((total, seconds) => total + seconds, 0)
    const elapsedMs = readyMs.at(-1)
    for (const [n, lease] of leases.entries()) await verify(lease.path, plan.boundaries[n])
    return {
      mode, jobs, firstMs: readyMs[0], elapsedMs, speed: +(duration * 1000 / elapsedMs).toFixed(2),
      cpuSeconds: values.hardware ? null : +cpuSeconds.toFixed(3), encoders: [...encoders], bytes: cache.bytes, readyMs
    }
  } finally {
    session.signal.abort()
    await Promise.allSettled(operations)
    for (const lease of leases) lease.release()
    await cache.close()
  }
}

function medians(rows) {
  const summary = {}
  for (const key of ['firstMs', 'elapsedMs', 'speed', 'cpuSeconds', 'bytes']) {
    if (rows[0][key] === null) continue
    const sorted = rows.map(row => row[key]).sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    summary[key] = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  }
  return summary
}

try {
  const { stdout } = await exec('ffmpeg', ['-version'])
  console.log(JSON.stringify({ ffmpeg: stdout.split('\n')[0], cpu: os.cpus()[0]?.model, runs, duration,
    source: values.hdr ? '2160p24 HEVC Main 10 PQ' : '1080p24 H.264 SDR', gopSeconds: gop, height,
    hardware: values.hardware ?? 'off', encoderThreads: threads ?? 'production' }))
  const media = await fixture()
  const rows = { segment: [], window: [], adaptive: [] }
  for (let trial = 0; trial < runs; trial++) {
    const modes = Object.keys(rows)
    const offset = trial % modes.length
    for (const mode of [...modes.slice(offset), ...modes.slice(0, offset)]) {
      const row = await measure(media, mode)
      rows[mode].push(row)
      console.log(JSON.stringify({ trial, ...row }))
    }
  }
  console.log(JSON.stringify({ medians: { segment: medians(rows.segment), window: medians(rows.window), adaptive: medians(rows.adaptive) } }))
} finally {
  await rm(root, { recursive: true, force: true })
}
