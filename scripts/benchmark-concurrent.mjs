// Two Chromium players share one production scheduler per trial. Collect metrics
// at the scheduler, cache and HTTP boundaries without changing production code.
import { readFile, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const ticks = process.platform === 'linux'
  ? Number((await promisify(execFile)('getconf', ['CLK_TCK']).catch(() => ({}))).stdout) : 0
async function childCpu() {
  if (!ticks) return null
  // Linux fields 16/17 count user and system ticks for reaped child processes.
  const fields = (await readFile('/proc/self/stat', 'utf8')).split(') ')[1].split(' ')
  return (Number(fields[13]) + Number(fields[14])) / ticks
}

function observe(service) {
  const wait = new Map()
  const encoded = new Map()
  const sent = new Set()
  const secondJob = Promise.withResolvers()
  const { scheduler, cache } = service
  const { submit } = scheduler
  const { acquire } = cache
  const { serve } = service
  scheduler.submit = function (owner, signal, task, ...rest) {
    if (!service.sessions.has(owner)) return submit.call(this, owner, signal, task, ...rest)
    const queued = performance.now()
    return submit.call(this, owner, signal, () => {
      if (!wait.has(owner)) wait.set(owner, [])
      wait.get(owner).push(Math.round(performance.now() - queued))
      if (wait.get(owner).length === 2) secondJob.resolve()
      return task()
    }, ...rest)
  }
  cache.acquire = function (key, generate) {
    return acquire.call(this, key, async file => {
      await generate(file)
      if (/\/\d+$/.test(key)) encoded.set(key, (await stat(file)).size)
    })
  }
  service.serve = function (session, revision, asset, req, res) {
    const segment = /^(\w+)-(\d+)\.ts$/.exec(asset)
    if (segment) res.once('finish', () => {
      if (res.statusCode === 200) sent.add([session.sessionId, revision, segment[1], segment[2]].join('/'))
    })
    return serve.call(this, session, revision, asset, req, res)
  }
  return {
    secondJob: secondJob.promise,
    measure(id) {
      const byViewer = [...encoded].filter(([key]) => key.startsWith(id + '/'))
      const sum = entries => entries.reduce((bytes, [, size]) => bytes + size, 0)
      return {
        queueWaitMs: wait.get(id) ?? [], encodedBytes: sum(byViewer),
        unusedBytes: sum(byViewer.filter(([key]) => !sent.has(key)))
      }
    },
    restore() {
      scheduler.submit = submit
      cache.acquire = acquire
      service.serve = serve
    }
  }
}

async function connection(page, mode, base) {
  await page.goto(base + '/' + mode)
  await page.waitForFunction(() => window.ready)
  const client = await page.context().newCDPSession(page)
  await client.send('Network.enable')
  const speed = mbps => client.send('Network.emulateNetworkConditions', {
    offline: false, latency: 100, downloadThroughput: mbps * 1e6 / 8, uploadThroughput: 1e6 / 8
  })
  await speed(3)
  return speed
}

async function pair(browser, base, mode, service) {
  const pages = await Promise.all([browser.newPage(), browser.newPage()])
  const observer = observe(service)
  const [first, second] = pages
  const advance = async (page, position) => {
    await page.waitForFunction(t => window.failure || document.querySelector('video').currentTime >= t, position, { timeout: 45000 })
    const failure = await page.evaluate(() => window.failure)
    if (failure) throw new Error(failure)
  }
  try {
    const [, slow] = await Promise.all(pages.map(page => connection(page, mode, base)))
    const before = await childCpu()
    await first.evaluate(() => window.start('auto'))
    const timeout = AbortSignal.timeout(15000)
    await Promise.race([observer.secondJob, new Promise((_, reject) => {
      timeout.addEventListener('abort', () => reject(new Error('No second encoding job')), { once: true })
    })])
    await second.evaluate(() => window.start('auto'))
    await Promise.all([advance(first, 3), advance(second, 2)])
    await first.evaluate(() => { document.querySelector('video').currentTime = 27 })
    await advance(first, 27.5)
    await first.evaluate(() => window.switchQuality(360))
    await slow(0.75)
    await Promise.all([advance(first, 35), advance(second, 12)])
    const players = await Promise.all(pages.map(async page => page.evaluate(() => ({
      id: window.controller.session.sessionId,
      firstPlaybackMs: Math.round(window.metrics.firstPlaybackMs),
      first360Ms: window.metrics.first360Ms ?? null,
      rebufferMs: Math.round(window.controller.telemetry.rebufferDurationMs),
      height: document.querySelector('video').videoHeight
    }))))
    await Promise.all(pages.map(page => page.evaluate(() => window.controller.destroy())))
    const after = await childCpu()
    return {
      childCpuSeconds: before == null ? null : +(after - before).toFixed(2),
      viewers: players.map(({ id, ...player }) => ({ ...player, ...observer.measure(id) }))
    }
  } finally {
    await Promise.allSettled(pages.map(page => page.close()))
    await Promise.allSettled([...service.sessions.values()].map(s => service.stop(s)))
    observer.restore()
  }
}

export async function concurrentTrials(browser, base, services, runs) {
  const modes = ['baseline', 'segment', 'adaptive']
  const rows = []
  for (let trial = 0; trial < runs; trial++) {
    for (let index = 0; index < modes.length; index++) {
      const mode = modes[(index + trial) % modes.length]
      const row = { mode, trial }
      try {
        Object.assign(row, await pair(browser, base, mode, services.get(mode)))
      } catch (error) {
        row.error = error.message.split('\n')[0]
        process.exitCode = 1
      }
      console.log(JSON.stringify(row))
      rows.push(row)
    }
  }
  function p95(values) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
    return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null
  }
  for (const mode of modes) {
    const good = rows.filter(row => row.mode === mode && !row.error)
    const players = good.flatMap(row => row.viewers)
    const mean = values => values.length ? Math.round(values.reduce((a, b) => a + b) / values.length) : null
    console.log(JSON.stringify({
      summary: true, mode, failedTrials: runs - good.length,
      p95StartupMs: p95(players.map(p => p.firstPlaybackMs)),
      p95QueueWaitMs: p95(players.flatMap(p => p.queueWaitMs)),
      p95First360Ms: p95(players.map(p => p.first360Ms)),
      reached360: players.filter(p => p.first360Ms != null).length,
      meanRebufferMs: mean(players.map(p => p.rebufferMs)),
      meanUnusedBytes: mean(players.map(p => p.unusedBytes)),
      meanChildCpuMsPerPair: mean(good.filter(row => row.childCpuSeconds != null).map(row => row.childCpuSeconds * 1000))
    }))
  }
}
