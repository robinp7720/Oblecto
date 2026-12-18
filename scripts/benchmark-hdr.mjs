// Compare software HDR filter orders without changing the server or using library media.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { SegmentEncoder } from '../src/lib/playback/SegmentEncoder.ts'
import { planPlayback } from '../src/lib/playback/planner.ts'

const exec = promisify(execFile)
const { values } = parseArgs({ options: {
  runs: { type: 'string', default: '3' },
  seek: { type: 'boolean', default: false }
} })
const runs = Number(values.runs)
assert(Number.isInteger(runs) && runs >= 1 && runs <= 30, 'Use 1–30 runs.')
const index = values.seek ? 1 : 0
const root = await mkdtemp(path.join(os.tmpdir(), 'oblecto-hdr-'))
const source = path.join(root, 'source.mkv')

async function probe(file) {
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', file])
  return JSON.parse(stdout).streams
}

// Reconstruct the old full-resolution tone map for comparison with production.
function resizeLate(args, height) {
  const i = args.indexOf('-vf') + 1
  const dimensions = `w=-2:h='min(${height},ih)'`
  const first = 'zscale=t=linear:npl=100'
  const early = `${first}:${dimensions}:f=bicubic`
  assert(i && args[i].startsWith(early + ',') && args[i].includes(',fps=30'), 'Review the changed production filter graph.')
  args[i] = args[i].replace(early, first).replace(',fps=30', `,scale=${dimensions},fps=30`)
}

async function measure(media, height, early, output) {
  const plan = planPlayback(media, { quality: height })
  assert(plan.hdr && plan.videoOperation === 'encode')
  let cpuSeconds, peakKiB
  const encoder = new SegmentEncoder({
    ffmpeg: () => 'ffmpeg',
    transcoding: () => ({ hardwareAcceleration: false }),
    run: async (binary, args, signal, timeout) => {
      if (!early) resizeLate(args, height)
      args[args.indexOf('-loglevel') + 1] = 'info'
      const { stderr } = await exec(binary, ['-benchmark', ...args], { signal, timeout })
      const times = /bench: utime=([\d.]+)s stime=([\d.]+)s/.exec(stderr)
      if (times) cpuSeconds = Number((Number(times[1]) + Number(times[2])).toFixed(3))
      peakKiB = Number(/bench: maxrss=(\d+)KiB/.exec(stderr)?.[1]) || undefined
    }
  })
  const session = { media, plan, signal: new AbortController(), delivery: {} }
  await encoder.segment(session, plan.renditions[0].id, index, output)
  const [video, audio] = await probe(output)
  assert.equal(audio.codec_name, 'aac')
  assert.equal(video.codec_name, 'h264')
  assert.equal(video.height, height)
  assert.equal(video.width, Math.round(8 * height / 9) * 2)
  assert.equal(video.pix_fmt, 'yuv420p')
  assert.equal(Number(video.nb_read_frames), 60)
  assert(Math.abs(Number(video.start_time) - index * 2) < 0.15, 'Unexpected video timestamp')
  assert(Math.abs(Number(video.start_time) - Number(audio.start_time)) < 0.15, 'Audio/video drift')
  for (const tag of ['color_space', 'color_transfer', 'color_primaries']) assert.equal(video[tag], 'bt709')
  return { ms: session.delivery.generationMs, cpuSeconds, peakKiB, bytes: (await stat(output)).size }
}

try {
  const { stdout } = await exec('ffmpeg', ['-version'])
  console.log(JSON.stringify({ ffmpeg: stdout.split('\n')[0], cpu: os.cpus()[0]?.model, runs, startSeconds: index * 2 }))
  // PQ tags exercise the HDR path. Test patterns cannot establish perceptual HDR quality.
  await exec('ffmpeg', [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=24,format=yuv420p10le',
    '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '4', '-c:v', 'libx265', '-preset', 'ultrafast',
    '-x265-params', 'pools=4:frame-threads=2:log-level=error:keyint=96:scenecut=0:colorprim=9:transfer=16:colormatrix=9',
    '-c:a', 'aac', source
  ])
  const media = { path: source, container: 'mkv', duration: 4, size: (await stat(source)).size, streams: await probe(source) }
  const current = path.join(root, 'current.ts')
  const early = path.join(root, 'early.ts')
  for (const height of [240, 720]) {
    for (let trial = 0; trial < runs; trial++) {
      const row = { height, trial }
      // Alternate order to distribute cache and thermal effects.
      for (const candidate of trial % 2 ? [true, false] : [false, true]) {
        row[candidate ? 'early' : 'legacy'] = await measure(media, height, candidate, candidate ? early : current)
      }
      const { stderr } = await exec('ffmpeg', [
        '-hide_banner', '-i', current, '-i', early, '-lavfi', '[0:v][1:v]ssim', '-an', '-f', 'null', '-'
      ])
      const similarity = /SSIM .* All:([\d.]+)/.exec(stderr)
      assert(similarity, 'Missing SSIM comparison')
      console.log(JSON.stringify({ ...row, ssim: Number(similarity[1]) }))
    }
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
