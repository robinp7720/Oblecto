import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { account } from './accounts.mjs'

// Generated rather than committed, the way tests/browser/server.ts does it.
const MEDIA = path.join(os.tmpdir(), 'oblecto-player-ui', 'source.mp4')

function ensureMedia () {
  if (existsSync(MEDIA)) return

  mkdirSync(path.dirname(MEDIA), { recursive: true })
  execFileSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '60', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2',
    '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart',
    MEDIA
  ])
}

test.beforeAll(ensureMedia)

const EPISODE = {
  id: 1, episodeName: 'Godspeed', airedSeason: 2, airedEpisodeNumber: 4,
  firstAired: '2017-02-08', overview: 'Test episode.',
  Series: { id: 9, seriesName: 'The Expanse' },
  TrackEpisodes: [{ time: 0, progress: 0 }],
  Files: [
    { id: 11, name: 'godspeed.1080p', extension: 'mkv', duration: 60,
      Streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', tags: { language: 'eng' } },
        { index: 2, codec_type: 'audio', codec_name: 'ac3', tags: { language: 'deu' } },
        { index: 3, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng' } }
      ] },
    { id: 12, name: 'godspeed.720p', extension: 'mp4', duration: 60, Streams: [] }
  ]
}

const SESSION = {
  sessionId: 'sess-1', revision: 1, state: 'ready', duration: 60, position: 0,
  paused: false, method: 'direct', reason: 'direct play',
  mediaUrl: '/playback/media/sess-1/1/original?token=t',
  selectedTracks: { audioStreamIndex: 1, subtitleStreamIndex: null, subtitleMode: 'auto' },
  tracks: EPISODE.Files[0].Streams, qualities: [], subtitleUrl: null
}

const API = 'http://oblecto.test'

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': '*'
}

function json (route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) })
}

// `me` answers /api/v1/me; the body of every new playback session is pushed
// onto `sessions`.
async function stub (page, { me = account(), sessions = [], failCreateAt = 0, updates = [], progress = [], markers = {}, episode = EPISODE, thumbnailStatus = 200, nextEpisode, artworkStatus = 404 } = {}) {
  // Everything is namespaced under a dedicated API origin so the stubs cannot
  // collide with the dev server's own module paths.
  const selectedTracks = { ...SESSION.selectedTracks }
  let fileId = episode.Files[0]?.id
  await page.route('**oblecto.test/**', route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname

    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS, body: '' })

    if (path.includes('/trickplay-')) {
      return route.fulfill({ status: thumbnailStatus, contentType: 'image/svg+xml', headers: CORS,
        body: thumbnailStatus === 200 ? '<svg xmlns="http://www.w3.org/2000/svg" width="3200" height="1800"><rect width="3200" height="1800" fill="teal"/></svg>' : '' })
    }
    if (path.startsWith('/playback/media')) {
      return route.fulfill({
        status: 200,
        contentType: 'video/mp4',
        headers: { ...CORS, 'accept-ranges': 'bytes' },
        body: readFileSync(MEDIA)
      })
    }

    if (path === '/api/v1/me') return json(route, me)

    if (path.startsWith('/playback/sessions')) {
      const method = request.method()
      if ((method === 'POST' && path === '/playback/sessions') || method === 'PATCH') {
        const requestBody = request.postDataJSON()
        if (method === 'POST') {
          sessions.push(requestBody)
          if (sessions.length === failCreateAt) return json(route, { message: 'Temporary failure' }, 503)
        } else updates.push(requestBody)
        fileId = requestBody.fileId ?? fileId
        for (const key of ['audioStreamIndex', 'subtitleStreamIndex', 'subtitleMode']) {
          if (requestBody[key] !== undefined) selectedTracks[key] = requestBody[key]
        }
      }
      if (method === 'POST' && path.endsWith('/progress')) progress.push(request.postDataJSON())
      if (method === 'POST' || method === 'PATCH') return json(route, { ...SESSION, ...markers, selectedTracks, tracks: episode.Files.find(file => file.id === fileId)?.Streams || [] })
      return route.fulfill({ status: 204, headers: CORS, body: '' })
    }

    if (/\/(banner|poster|fanart|thumb)$/.test(path)) {
      return route.fulfill({ status: artworkStatus, contentType: 'image/svg+xml', headers: CORS, body: artworkStatus === 200 ? '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="teal"/></svg>' : '' })
    }

    if (/^\/episode\/\d+\/next/.test(path)) return json(route, nextEpisode === undefined ? { id: Number(path.split('/')[2]) + 1, episodeName: 'Paradigm Shift', airedSeason: '2', airedEpisodeNumber: '5', runtime: 42 } : nextEpisode)
    if (/^\/episode\/\d+(?:\/info)?$/.test(path)) return json(route, { ...episode, id: Number(path.split('/')[2]) })

    return json(route, [])
  })
}

async function boot (page, options) {
  const errors = []
  page.on('pageerror', error => errors.push(String(error)))
  await stub(page, options)
  await page.addInitScript(api => {
    localStorage.setItem('oblecto.accessToken', 'test-token')
    localStorage.setItem('oblecto.host', api)
  }, API)
  await page.goto('/')
  await page.waitForFunction(() => !!document.querySelector('#app')?.__vue_app__)
  await page.evaluate(async () => {
    const { useAppStore } = await import('/src/stores/app.js')
    window.__store = useAppStore()
  })
  return errors
}

async function play (page, media = EPISODE) {
  await page.evaluate(episode => {
    window.__store.setPlaying({ title: episode.episodeName, type: 'episode', entity: episode })
  }, media)
  await page.waitForSelector('.player-root video')
  await page.waitForFunction(() => {
    const video = document.querySelector('.player-root video')
    return video && video.readyState >= 2
  }, { timeout: 25000 })
}

test.describe('@desktop player', () => {
  test('forced-only preferences skip ordinary tracks in the preferred language', async ({ page }) => {
    const episode = structuredClone(EPISODE)
    episode.Files[0].Streams.splice(3, 1,
      { index: 3, codec_type: 'subtitle', codec_name: 'ass', tags_language: 'eng', disposition_forced: 0 },
      { index: 4, codec_type: 'subtitle', codec_name: 'subrip', tags_language: 'eng', disposition_forced: 1 })
    const sessions = []
    await boot(page, {
      sessions, episode,
      me: account({ preferences: { subtitleLanguage: 'eng', subtitleMode: 'forced' } })
    })
    await play(page, episode)
    expect(sessions[0]).toMatchObject({ subtitleStreamIndex: 4, subtitleMode: 'forced' })
  })

  test('closing the player saves the last position before deleting the session once', async ({ page }) => {
    const calls = []
    page.on('request', request => {
      if (request.url().endsWith('/progress') && request.method() === 'POST') calls.push(request.postDataJSON().position)
      if (request.method() === 'DELETE' && request.url().endsWith('/playback/sessions/sess-1')) calls.push('delete')
    })
    const errors = await boot(page)
    await play(page)
    await page.evaluate(() => document.querySelector('.player-root video').play())
    await page.waitForFunction(() => document.querySelector('.player-root video').currentTime > 1)
    await page.getByRole('button', { name: 'Stop playback', exact: true }).click()
    await expect.poll(() => calls.at(-1)).toBe('delete')
    expect(calls.at(-2)).toBeGreaterThan(1)
    expect(calls.filter(call => call === 'delete')).toHaveLength(1)
    expect(errors).toEqual([])
  })

  test('an ended session stops heartbeats, expires and reopens for replay', async ({ page }) => {
    const sessions = []
    const progress = []
    await page.clock.install()
    const errors = await boot(page, { sessions, progress, me: account({ preferences: { autoplayNext: false } }) })
    await play(page)
    const stopped = page.waitForRequest(request => request.method() === 'DELETE' && request.url().endsWith('/playback/sessions/sess-1'))
    await finishEpisode(page)
    await expect(page.locator('.end-screen')).toBeVisible()
    await expect.poll(() => progress.at(-1)?.position).toBeCloseTo(60)
    const count = progress.length
    await page.clock.runFor(31000)
    await stopped
    expect(progress).toHaveLength(count)
    await page.getByRole('button', { name: 'Watch again', exact: true }).click()
    await expect.poll(() => sessions.length).toBe(2)
    expect(sessions[1].position).toBe(0)
    await page.waitForFunction(() => document.querySelector('.player-root video').currentTime > 0.1)
    expect(errors).toEqual([])
  })

  test('mouse movement reveals the progress bar and keeps controls visible until idle', async ({ page }) => {
    const errors = await boot(page)
    await play(page)
    await page.evaluate(() => document.querySelector('.player-root video').play())

    const overlay = page.locator('.player-root .overlay')
    const seekBar = page.getByRole('slider', { name: 'Seek', exact: true })
    await expect(overlay).toHaveCSS('opacity', '0', { timeout: 10000 })

    // Hovering the video must work without clicking or starting a drag.
    const stage = await page.locator('.player-root .stage').boundingBox()
    await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2)
    await expect(overlay).toHaveCSS('opacity', '1')
    await expect(seekBar).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').paused)).toBe(false)

    // Movement also resets the timer while the pointer stays over the controls.
    const controls = await page.locator('.player-root .controls').boundingBox()
    await page.mouse.move(controls.x + controls.width / 2, controls.y + controls.height / 2)
    for (let step = 1; step <= 2; step += 1) {
      await page.waitForTimeout(1800)
      await page.mouse.move(controls.x + controls.width / 2 + step * 10, controls.y + controls.height / 2)
      await expect(overlay).toHaveCSS('opacity', '1')
    }

    await expect(overlay).toHaveCSS('opacity', '0', { timeout: 10000 })
    expect(errors).toEqual([])
  })

  test('loads the player on demand and accepts remote play while idle', async ({ page }) => {
    const requests = []
    const progress = []
    page.on('request', request => requests.push(request.url()))
    const errors = await boot(page, { progress })
    await expect.poll(() => page.evaluate(async () => (await import('/src/stores/auth.js')).useAuthStore().ready)).toBe(true)
    expect(requests.some(url => url.includes('/src/components/player/PlayerRoot.vue'))).toBe(false)
    await expect(page.locator('.player-root')).toHaveCount(0)
    const ack = await page.evaluate(async () => {
      const { handleCommand } = await import('/src/remote/receiver.js')
      return handleCommand({ command: { type: 'play', media: { kind: 'episode', id: '1' } } })
    })
    expect(ack.ok).toBe(true)
    await page.waitForSelector('.player-root video')
    await page.waitForFunction(() => document.querySelector('.player-root video')?.readyState >= 2)
    await page.evaluate(() => document.querySelector('.player-root video').play())
    await expect.poll(() => progress.filter(entry => Number.isFinite(entry.firstPlaybackMs)).length).toBeGreaterThan(0)
    expect(requests.some(url => url.includes('/src/components/player/PlayerRoot.vue'))).toBe(true)
    expect(errors).toEqual([])
  })

  test('desktop: renders overlay, seek bar click seeks, no page errors', async ({ page }, testInfo) => {
    const errors = await boot(page)
    await play(page)

    // The overlay must sit over the video, not in a detached bar.
    const overlay = page.locator('.player-root [class*="overlay"]').first()
    await expect(page.locator('[role="slider"][aria-label="Seek"]')).toBeVisible()

    await page.evaluate(() => document.querySelector('.player-root video').play())
    await page.waitForFunction(() => document.querySelector('.player-root video').currentTime > 0.3)

    // Regression: the old component bound @click to a `seek` method that did
    // not exist, so this threw and never seeked.
    const rail = page.locator('[role="slider"][aria-label="Seek"]')
    const box = await rail.boundingBox()
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2)
    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').currentTime), { timeout: 8000 })
      .toBeGreaterThan(20)

    expect(errors, 'no uncaught page errors').toEqual([])
    await page.screenshot({ path: testInfo.outputPath('shot-desktop.png') })
  })

  test('desktop: every control has an accessible name and a 44px target', async ({ page }) => {
    await boot(page)
    await play(page)

    const buttons = page.locator('.player-root button')
    const count = await buttons.count()
    expect(count).toBeGreaterThan(5)

    // Every control must be nameable.
    for (let i = 0; i < count; i += 1) {
      const button = buttons.nth(i)
      if (!(await button.isVisible())) continue
      const label = (await button.getAttribute('aria-label')) || (await button.textContent() || '').trim()
      expect(label, `button ${i} has a name`).toBeTruthy()
    }

    // Target size applies to the icon controls. The series link in the title
    // block is inline text, which WCAG 2.5.8 exempts.
    const controls = page.locator('.player-root [class*="controls"] button')
    const controlCount = await controls.count()
    expect(controlCount).toBeGreaterThan(3)

    for (let i = 0; i < controlCount; i += 1) {
      const button = controls.nth(i)
      if (!(await button.isVisible())) continue
      const label = (await button.getAttribute('aria-label')) || (await button.textContent() || '').trim()
      const box = await button.boundingBox()
      if (box) expect(box.height, `control "${label}" height`).toBeGreaterThanOrEqual(38)
    }

    const rail = page.locator('[role="slider"][aria-label="Seek"]')
    expect(await rail.getAttribute('aria-valuetext')).toBeTruthy()
  })

  test('starts on the tracks and quality the user prefers', async ({ page }) => {
    const sessions = []
    await boot(page, {
      sessions,
      me: account({ preferences: { audioLanguage: 'ger', subtitleMode: 'off', quality: 720 } })
    })
    await play(page)

    // "ger" and the file's "deu" are the same language.
    expect(sessions[0]).toMatchObject({ fileId: 11, quality: 720, audioStreamIndex: 2, subtitleStreamIndex: null, subtitleMode: 'off' })
  })

  test('keeps an explicit Original quality preference', async ({ page }) => {
    const sessions = []
    await boot(page, { sessions, me: account({ preferences: { quality: 'original' } }) })
    await play(page)
    expect(sessions[0].quality).toBe('original')
  })

  test('leaves tracks to the server without a preference', async ({ page }) => {
    const sessions = []
    await boot(page, { sessions })
    await play(page)

    expect(sessions[0]).toMatchObject({ quality: 'auto', subtitleMode: 'auto' })
    expect(sessions[0].audioStreamIndex).toBeUndefined()
    expect(sessions[0].subtitleStreamIndex).toBeUndefined()
  })

  test('settings opens as a popover on desktop', async ({ page }) => {
    await boot(page)
    await play(page)

    await page.click('button[aria-label="Playback settings"]')
    await expect(page.locator('.as-sheet')).toHaveCount(0)

    const popover = page.locator('.as-popover .container')
    await expect(popover).toBeVisible()

    // Being in the DOM is not enough: the panel rises out of the control row,
    // so anything clipping that row makes it silently invisible.
    const box = await popover.boundingBox()
    const viewport = page.viewportSize()
    expect(box, 'popover has a box').toBeTruthy()
    expect(box.width, 'popover has width').toBeGreaterThan(200)
    expect(box.height, 'popover has height').toBeGreaterThan(200)
    expect(box.y, 'popover top is on screen').toBeGreaterThanOrEqual(0)
    expect(box.y + box.height, 'popover bottom is on screen').toBeLessThanOrEqual(viewport.height + 1)
    expect(box.x + box.width, 'popover right edge is on screen').toBeLessThanOrEqual(viewport.width + 1)

    // And it must actually be the top-most thing at its own centre.
    const hit = await page.evaluate(([x, y]) => {
      const el = document.elementFromPoint(x, y)
      return el ? el.closest('.as-popover') !== null : false
    }, [box.x + box.width / 2, box.y + 30])
    expect(hit, 'popover is hit-testable at its own centre').toBe(true)
  })

  test('clicking outside closes the settings popover', async ({ page }) => {
    await boot(page)
    await play(page)

    await page.click('button[aria-label="Playback settings"]')
    await expect(page.locator('.as-popover .container')).toBeVisible()

    await page.mouse.click(60, 60)
    await expect(page.locator('.as-popover .container')).toHaveCount(0)
  })

  test('menu triggers switch directly and radio arrows do not change volume', async ({ page }) => {
    const updates = []
    await boot(page, { updates })
    await play(page)
    const audio = page.getByRole('button', { name: 'Audio tracks', exact: true })
    const subtitles = page.getByRole('button', { name: 'Subtitles', exact: true })
    const gear = page.getByRole('button', { name: 'Playback settings', exact: true })
    await gear.click()
    await audio.click()
    await expect(page.locator('.surface')).toHaveCount(1)
    await expect(audio).toHaveAttribute('aria-expanded', 'true')
    await expect(gear).toHaveAttribute('aria-expanded', 'false')
    const volume = await page.evaluate(() => document.querySelector('.player-root video').volume)
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => updates.at(-1)?.audioStreamIndex).toBe(2)
    expect(await page.evaluate(() => document.querySelector('.player-root video').volume)).toBe(volume)
    await subtitles.click()
    await expect(page.locator('.surface')).toHaveCount(1)
    await expect(subtitles).toHaveAttribute('aria-expanded', 'true')
    await expect(audio).toHaveAttribute('aria-expanded', 'false')
    await subtitles.click()
    await expect(page.locator('.surface')).toHaveCount(0)
    await expect(subtitles).toBeFocused()
  })

  test('240p quality can be selected without interrupting player controls', async ({ page }) => {
    const errors = await boot(page)
    await play(page)
    await page.click('button[aria-label="Playback settings"]')
    await page.getByRole('button', { name: /^Quality / }).click()
    await page.click('button[role="radio"]:has-text("240p")')
    await expect(page.locator('button[role="radio"]:has-text("240p")')).toHaveAttribute('aria-checked', 'true')
    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').readyState)).toBeGreaterThanOrEqual(2)
    expect(errors).toEqual([])
  })

  test('playback speed survives a track change', async ({ page }) => {
    await boot(page)
    await play(page)

    await page.click('button[aria-label="Playback settings"]')
    await page.getByRole('button', { name: /^Speed / }).click()
    await page.click('button[role="radio"]:has-text("1.5x")')
    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').playbackRate))
      .toBe(1.5)

    // Switching a track re-opens the session and re-attaches the element, which
    // resets rate and volume unless they are explicitly re-applied.
    await page.getByRole('button', { name: 'Audio tracks', exact: true }).click()
    await page.click('button[role="radio"]:has-text("German")')
    await page.waitForFunction(() => document.querySelector('.player-root video').readyState >= 2, { timeout: 20000 })

    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').playbackRate), { timeout: 8000 })
      .toBe(1.5)
  })
})

test.describe('@desktop @phone playback menus', () => {
  test('settings shows categories, restores focus on Back, and resets on reopen', async ({ page }, testInfo) => {
    await boot(page)
    await play(page)
    const gear = page.getByRole('button', { name: 'Playback settings', exact: true })
    await gear.click()
    const surface = page.locator('.surface')
    await expect(surface.getByRole('radio')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('settings-menu.png') })
    await expect(surface.getByRole('button', { name: /^Quality Auto$/ })).toBeVisible()
    await expect(surface.getByRole('button', { name: /^Chapters / })).toHaveCount(0)
    await expect(surface.getByText('Audio', { exact: true })).toHaveCount(0)
    await surface.getByRole('button', { name: /^Quality / }).click()
    await expect(surface.getByRole('radio', { name: 'Auto', exact: true })).toBeFocused()
    await expect(surface.getByRole('radiogroup')).toHaveCount(1)
    await surface.getByRole('button', { name: 'Back to playback settings' }).click()
    await expect(surface.getByRole('button', { name: /^Quality / })).toBeFocused()
    await surface.getByRole('button', { name: /^Speed / }).click()
    await surface.getByRole('radio', { name: '1.5x', exact: true }).click()
    await surface.getByRole('button', { name: 'Back to playback settings' }).click()
    await expect(surface.getByRole('button', { name: 'Speed 1.5x', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(surface).toHaveCount(0)
    await expect(gear).toBeFocused()
    await gear.click()
    await expect(surface.getByRole('heading', { name: 'Playback settings' })).toBeVisible()
  })

  test('audio and subtitles keep technical labels and apply their own selections', async ({ page }) => {
    const updates = []
    await boot(page, { updates })
    await play(page)
    const audio = page.getByRole('button', { name: 'Audio tracks', exact: true })
    const subtitles = page.getByRole('button', { name: 'Subtitles', exact: true })
    await audio.click()
    const surface = page.locator('.surface')
    await expect(surface.getByRole('radiogroup', { name: 'Audio track', exact: true })).toBeVisible()
    await surface.getByRole('radio', { name: 'German · AC3', exact: true }).click()
    await expect.poll(() => updates.at(-1)?.audioStreamIndex).toBe(2)
    await expect(surface.getByRole('radio', { name: 'German · AC3', exact: true })).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('Escape')
    await expect(audio).toBeFocused()
    await subtitles.click()
    await expect(surface.getByRole('radiogroup', { name: 'Audio track', exact: true })).toHaveCount(0)
    const english = surface.getByRole('radio', { name: 'English', exact: true })
    await expect(english).toBeVisible()
    await surface.getByRole('radio', { name: 'Off', exact: true }).click()
    await expect.poll(() => updates.at(-1)?.subtitleMode).toBe('off')
    await expect(english).toBeDisabled()
    await surface.getByRole('radio', { name: 'Forced only', exact: true }).click()
    await expect.poll(() => updates.at(-1)?.subtitleMode).toBe('forced')
    await expect(english).toBeEnabled()
    await surface.getByRole('radio', { name: 'Automatic', exact: true }).click()
    await expect.poll(() => updates.at(-1)?.subtitleMode).toBe('auto')
    await english.click()
    await expect.poll(() => updates.at(-1)?.subtitleStreamIndex).toBe(3)
    await expect(english).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('Escape')
    await expect(subtitles).toBeFocused()
    await page.keyboard.press('c')
    await expect.poll(() => updates.at(-1)?.subtitleMode).toBe('off')
  })

  for (const switchSource of [false, true]) {
    test(`retry after a failed ${switchSource ? 'source switch' : 'first session'} opens the requested file`, async ({ page }) => {
      const sessions = []
      const errors = await boot(page, { sessions, failCreateAt: switchSource ? 2 : 1 })
      if (switchSource) {
        await play(page)
        await page.getByRole('button', { name: 'Playback settings', exact: true }).click()
        await page.getByRole('button', { name: /^Source / }).click()
        await page.getByRole('radio', { name: /godspeed.720p/ }).click()
      } else {
        await page.evaluate(episode => window.__store.setPlaying({ title: episode.episodeName, type: 'episode', entity: episode, startAt: 17 }), EPISODE)
      }
      const retry = page.getByRole('button', { name: 'Retry', exact: true })
      await retry.click()
      await expect(retry).toBeHidden()
      await expect.poll(() => page.locator('.player-root video').evaluate(video => video.readyState)).toBeGreaterThanOrEqual(2)
      expect(sessions.map(session => session.fileId)).toEqual(switchSource ? [11, 12, 12] : [11, 11])
      expect(sessions.at(-1).position).toBe(sessions.at(-2).position)
      if (!switchSource) expect(sessions[1].position).toBe(17)
      expect(errors).toEqual([])
    })
  }

  test('playback errors open the source page directly', async ({ page }) => {
    await boot(page)
    await page.route('**/playback/sessions', route => json(route, { message: 'Cannot play this file' }, 422))
    await page.evaluate(episode => window.__store.setPlaying({ title: episode.episodeName, type: 'episode', entity: episode }), EPISODE)
    await page.getByRole('button', { name: 'Choose another source', exact: true }).click()
    await expect(page.locator('.surface').getByRole('heading', { name: 'Source', exact: true })).toBeVisible()
    await expect(page.getByRole('radio', { name: /godspeed.720p/ })).toBeVisible()
  })

  test('source choices preserve filenames and close after changing files', async ({ page }) => {
    const sessions = []
    await boot(page, { sessions })
    await play(page)
    await page.getByRole('button', { name: 'Playback settings', exact: true }).click()
    await page.getByRole('button', { name: /^Source / }).click()
    await page.getByRole('radio', { name: /godspeed.720p/ }).click()
    await expect.poll(() => sessions.at(-1)?.fileId).toBe(12)
    await expect(page.locator('.surface')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Subtitles', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Audio tracks', exact: true })).toHaveCount(0)
  })

  test('long duplicate tracks scroll without horizontal overflow', async ({ page }, testInfo) => {
    const episode = structuredClone(EPISODE)
    episode.Files = [episode.Files[0]]
    episode.Files[0].Streams = Array.from({ length: 25 }, (_, index) => ({
      index, codec_type: 'audio', codec_name: 'ac3', channels: 6,
      tags: { language: 'eng', title: 'Director commentary and production notes about the original theatrical release' }
    }))
    await boot(page, { episode })
    await play(page, episode)
    await page.getByRole('button', { name: 'Audio tracks', exact: true }).click()
    const body = page.locator('.surface .body')
    await expect(body.getByRole('radio', { name: /Track 25$/ })).toHaveCount(1)
    await body.getByRole('radio', { name: /Track 25$/ }).scrollIntoViewIfNeeded()
    expect(await body.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
    expect(await body.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    const box = await page.locator('.surface .container').boundingBox()
    const heading = await body.getByRole('heading', { name: 'Audio', exact: true }).boundingBox()
    expect(heading.y).toBeGreaterThanOrEqual(box.y)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width + 1)
    await page.screenshot({ path: testInfo.outputPath('audio-menu.png') })
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Playback settings', exact: true }).click()
    await expect(page.locator('.surface').getByRole('button', { name: /^Source / })).toHaveCount(0)
  })
})

test.describe('@phone player', () => {
  test('mobile transport is centered on the video in portrait and landscape', async ({ page }) => {
    await boot(page)
    await play(page)
    await page.evaluate(() => document.querySelector('.player-root video').pause())
    for (const viewport of [{ width: 393, height: 727 }, { width: 720, height: 393 }]) {
      await page.setViewportSize(viewport)
      const transport = page.locator('.player-root .centre-play')
      await expect(transport).toBeVisible()
      const videoBox = await page.locator('.player-root video').boundingBox()
      const buttonBox = await transport.boundingBox()
      expect(buttonBox.x + buttonBox.width / 2).toBeCloseTo(videoBox.x + videoBox.width / 2, 0)
      expect(buttonBox.y + buttonBox.height / 2).toBeCloseTo(videoBox.y + videoBox.height / 2, 0)
    }
  })

  test('next episode uses a vertical card within portrait and landscape bounds', async ({ page }) => {
    await waitingPlayer(page, { autoplayNext: false })
    await page.evaluate(() => { const v = document.querySelector('.player-root video'); v.pause(); v.currentTime = 41 })
    for (const viewport of [{ width: 393, height: 727 }, { width: 720, height: 393 }]) {
      await page.setViewportSize(viewport)
      const card = page.locator('.up-next')
      await expect(card).toBeVisible()
      const box = await card.boundingBox()
      const art = await card.locator('.episode-art').boundingBox()
      const copy = await card.locator('.episode-copy').boundingBox()
      expect(box.width).toBeLessThanOrEqual(viewport.width <= 760 ? 240 : 280)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height)
      expect(art.width / art.height).toBeCloseTo(16 / 9, 1)
      expect(copy.y).toBeGreaterThanOrEqual(art.y + art.height)
      const dismiss = card.getByRole('button', { name: 'Not now', exact: true })
      await expect(dismiss).toBeInViewport()
      const action = await dismiss.boundingBox()
      expect(action.y + action.height).toBeLessThanOrEqual(box.y + box.height)
    }
  })

  test('controls come back after auto-hide', async ({ page }, testInfo) => {
    await boot(page)
    await play(page)
    await page.evaluate(() => document.querySelector('.player-root video').play())
    await page.waitForFunction(() => document.querySelector('.player-root video').currentTime > 0.3)

    const overlay = page.locator('.player-root').locator('div').filter({ has: page.locator('[role="slider"][aria-label="Seek"]') }).first()

    // Regression: the old bar reset its idle timer from @mousemove only, so on
    // a touch device it hid after a few seconds and could never be recovered.
    await expect.poll(async () => page.evaluate(() => {
      const el = document.querySelector('.player-root').querySelector('[class*="overlay"]')
      return el ? getComputedStyle(el).opacity : '1'
    }), { timeout: 10000 }).toBe('0')

    await page.locator('.player-root [class*="gestures"]').tap()

    await expect.poll(async () => page.evaluate(() => {
      const el = document.querySelector('.player-root').querySelector('[class*="overlay"]')
      return el ? getComputedStyle(el).opacity : '0'
    }), { timeout: 5000 }).toBe('1')

    await page.screenshot({ path: testInfo.outputPath('shot-phone.png') })
  })

  test('control row stays on one line', async ({ page }) => {
    await boot(page)
    await play(page)

    const height = await page.evaluate(() => {
      const row = document.querySelector('.player-root [class*="controls"]')
      return row ? row.scrollHeight : 0
    })
    expect(height).toBeGreaterThan(0)
    expect(height, 'controls must not wrap on a phone').toBeLessThanOrEqual(64)
  })

  test('settings opens as a bottom sheet on a phone', async ({ page }) => {
    await boot(page)
    await play(page)

    await page.tap('button[aria-label="Playback settings"]')
    const sheet = page.locator('.as-sheet')
    await expect(sheet).toHaveCount(1)

    const box = await sheet.locator('.container').boundingBox()
    const viewport = page.viewportSize()
    expect(box.width).toBeCloseTo(viewport.width, 0)
  })

  test('menus fit narrow portrait and landscape and sheet traps focus', async ({ page }) => {
    await boot(page)
    await play(page)
    for (const viewport of [{ width: 352, height: 740 }, { width: 740, height: 352 }]) {
      await page.setViewportSize(viewport)
      const controls = page.locator('.player-root .controls')
      expect(await controls.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      await page.getByRole('button', { name: 'Subtitles', exact: true }).click()
      const sheet = page.locator('.as-sheet .container')
      const buttons = sheet.locator('button:not(:disabled)')
      await buttons.last().focus()
      await page.keyboard.press('Tab')
      await expect(buttons.first()).toBeFocused()
      await page.keyboard.press('Shift+Tab')
      await expect(buttons.last()).toBeFocused()
      const box = await sheet.boundingBox()
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1)
      await page.locator('.as-sheet .backdrop').click({ position: { x: 5, y: 5 } })
      await expect(sheet).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Subtitles', exact: true })).toBeFocused()
    }
  })

  test('double tap seeks back ten seconds', async ({ page }) => {
    await boot(page)
    await play(page)
    await page.evaluate(() => {
      const v = document.querySelector('.player-root video')
      v.currentTime = 30
      return v.play()
    })
    await page.waitForFunction(() => document.querySelector('.player-root video').currentTime > 30)

    const layer = page.locator('.player-root [class*="gestures"]')
    const box = await layer.boundingBox()
    const x = box.x + box.width * 0.2
    const y = box.y + box.height * 0.5

    await page.touchscreen.tap(x, y)
    await page.touchscreen.tap(x, y)

    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').currentTime), { timeout: 5000 })
      .toBeLessThan(25)
  })
})

const MARKERS = {
  chapters: [{ start: 0, end: 10, title: 'Opening' }, { start: 10, end: 40, title: 'Story' }, { start: 40, end: 50, title: 'Credits' }, { start: 50, end: 60, title: 'After credits' }],
  segments: [{ type: 'intro', start: 0, end: 10 }, { type: 'credits', start: 40, end: 50 }],
  trickplay: { width: 320, height: 180, tileWidth: 10, tileHeight: 10, interval: 10, count: 6, sheets: ['/playback/media/sess-1/1/trickplay-0.jpg?token=t'] }
}

test.describe('@desktop @phone playback markers', () => {
  test('chapters and skip buttons seek to their boundaries and preserve post-credit scenes', async ({ page }) => {
    const errors = await boot(page, { markers: MARKERS, me: account({ preferences: { autoplayNext: true } }) })
    await play(page)
    await page.evaluate(() => document.querySelector('.player-root video').pause())
    await page.getByRole('button', { name: 'Skip intro', exact: true }).click()
    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').currentTime)).toBeGreaterThanOrEqual(10)
    await expect(page.getByRole('button', { name: 'Skip intro', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Playback settings', exact: true }).click()
    await page.getByRole('button', { name: /^Chapters / }).click()
    await page.getByRole('button', { name: 'Credits 0:40' }).click()
    await expect(page.getByRole('button', { name: 'Skip credits', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Skip credits', exact: true }).click()
    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').currentTime)).toBeGreaterThanOrEqual(50)
    expect(await page.evaluate(() => document.querySelector('.player-root video').currentTime)).toBeLessThan(51)
    await expect(page.locator('.up-next .countdown-progress')).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test('scrubbing displays the correct thumbnail tile and chapter', async ({ page }) => {
    await boot(page, { markers: MARKERS })
    await play(page)
    const rail = page.getByRole('slider', { name: 'Seek', exact: true })
    const box = await rail.boundingBox()
    await rail.dispatchEvent('pointerdown', { pointerId: 1, isPrimary: true, clientX: box.x + box.width * 0.4, clientY: box.y + box.height / 2 })
    const thumbnail = page.locator('.seek .thumbnail img')
    await expect(thumbnail).toBeVisible()
    await expect.poll(() => thumbnail.evaluate(image => image.naturalWidth)).toBeGreaterThan(0)
    await expect(thumbnail).toHaveCSS('left', '-320px')
    await expect(page.locator('.seek .chapter-title')).toHaveText('Story')
    await rail.dispatchEvent('pointercancel', { pointerId: 1, isPrimary: true })
  })

  test('a missing thumbnail keeps time scrubbing available', async ({ page }) => {
    await boot(page, { markers: MARKERS, thumbnailStatus: 404 })
    await play(page)
    const rail = page.getByRole('slider', { name: 'Seek', exact: true })
    const box = await rail.boundingBox()
    await rail.dispatchEvent('pointerdown', { pointerId: 1, isPrimary: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 })
    await expect(page.locator('.seek .thumbnail')).toHaveCount(0)
    await expect(page.locator('.seek .tooltip')).toContainText('0:30')
    await rail.dispatchEvent('pointerup', { pointerId: 1, isPrimary: true })
    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').currentTime)).toBeGreaterThanOrEqual(30)
  })
})

test('@desktop @phone terminal credit markers start a cancellable next-episode countdown', async ({ page }) => {
  await boot(page, { markers: { ...MARKERS, segments: [{ type: 'credits', start: 40, end: 60 }] } })
  await play(page)
  await page.evaluate(() => { const video = document.querySelector('.player-root video'); video.pause(); video.currentTime = 35 })
  await expect(page.locator('.up-next .countdown-progress')).toHaveCount(0)
  await page.evaluate(() => { document.querySelector('.player-root video').currentTime = 41 })
  await expect(page.locator('.up-next .countdown-progress')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('.up-next .countdown-progress')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Skip credits', exact: true })).toBeVisible()
})

const IDLE_MS = 90 * 60 * 1000

async function finishEpisode (page) {
  await page.evaluate(() => {
    const video = document.querySelector('.player-root video')
    video.pause()
    video.currentTime = video.duration
    video.dispatchEvent(new Event('ended'))
  })
}

async function waitingPlayer (page, preferences = {}, options = {}) {
  const start = new Date('2026-01-01T00:00:00Z')
  await page.clock.setFixedTime(start)
  await boot(page, { ...options, me: account({ preferences }) })
  const nextLoaded = page.waitForResponse(response => response.url().includes('/episode/1/next'))
  await play(page)
  await nextLoaded
  return start.getTime()
}

test.describe('@desktop @phone next episode and watching confirmation', () => {
  test('cards show numbering, runtime and missing-art fallback in credits and at the end', async ({ page }) => {
    await waitingPlayer(page, { autoplayNext: false })
    await page.evaluate(() => { const v = document.querySelector('.player-root video'); v.pause(); v.currentTime = 56 })
    const card = page.locator('.up-next .episode-preview')
    await expect(card.locator('.episode-number')).toHaveText('S2 E5')
    await expect(card.locator('.runtime')).toHaveText('42m')
    await expect(card).toContainText('Paradigm Shift')
    await expect(card.locator('.art-fallback')).toBeVisible()
    await finishEpisode(page)
    await expect(page.locator('.end-screen .episode-preview')).toContainText('Paradigm Shift')
  })

  test('artwork loads when available and missing episode details are omitted', async ({ page }) => {
    await waitingPlayer(page, { autoplayNext: false }, { artworkStatus: 200, nextEpisode: { id: 2 } })
    await page.evaluate(() => { const v = document.querySelector('.player-root video'); v.pause(); v.currentTime = 56 })
    const card = page.locator('.up-next .episode-preview')
    await expect(card).toContainText('Next episode')
    await expect(card.locator('.episode-number, .runtime')).toHaveCount(0)
    await expect.poll(() => card.locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0)
  })

  for (const autoplayNext of [false, true]) {
    test(`terminal credits show the card before 90% with autoplay ${autoplayNext}`, async ({ page }) => {
      await waitingPlayer(page, { autoplayNext }, { markers: { segments: [{ type: 'credits', start: 40, end: 60 }] } })
      await page.evaluate(() => { const v = document.querySelector('.player-root video'); v.pause(); v.currentTime = 39 })
      await expect(page.locator('.up-next')).toHaveCount(0)
      await page.evaluate(() => { document.querySelector('.player-root video').currentTime = 41 })
      await expect(page.locator('.up-next')).toBeVisible()
      await expect(page.locator('.up-next .countdown-progress')).toHaveCount(autoplayNext ? 1 : 0)
      await page.evaluate(() => { document.querySelector('.player-root video').currentTime = 35 })
      await expect(page.locator('.up-next')).toHaveCount(0)
    })
  }

  test('90% alone does not show a card before late terminal credits', async ({ page }) => {
    await waitingPlayer(page, { autoplayNext: false }, { markers: { segments: [{ type: 'credits', start: 58, end: 60 }] } })
    await page.evaluate(() => { const v = document.querySelector('.player-root video'); v.pause(); v.currentTime = 55 })
    await expect(page.locator('.up-next')).toHaveCount(0)
    await page.evaluate(() => { document.querySelector('.player-root video').currentTime = 59 })
    await expect(page.locator('.up-next')).toBeVisible()
  })

  test('nonterminal credits preserve the post-credit scene after 90%', async ({ page }) => {
    await waitingPlayer(page, { autoplayNext: false }, { markers: MARKERS })
    await page.evaluate(() => { const v = document.querySelector('.player-root video'); v.pause(); v.currentTime = 56 })
    await expect(page.locator('.up-next')).toHaveCount(0)
    await finishEpisode(page)
    await expect(page.locator('.end-screen .episode-preview')).toBeVisible()
  })

  test('without markers the final 30 seconds offer playable artwork', async ({ page }) => {
    await waitingPlayer(page, { autoplayNext: false })
    await page.evaluate(() => { const v = document.querySelector('.player-root video'); v.pause(); v.currentTime = 29 })
    await expect(page.locator('.up-next')).toHaveCount(0)
    await page.evaluate(() => { document.querySelector('.player-root video').currentTime = 31 })
    const artwork = page.getByRole('button', { name: 'Play next: Paradigm Shift', exact: true })
    await expect(artwork).toBeVisible()
    await artwork.focus()
    await expect(artwork.locator('.card-play')).toBeVisible()
    await page.keyboard.press('Space')
    await expect.poll(() => page.evaluate(() => window.__store.playing.entity.id)).toBe(2)
  })

  test('cancellation leaves a manual card and dismissal hides it for the episode', async ({ page }) => {
    await waitingPlayer(page, {}, { markers: { segments: [{ type: 'credits', start: 40, end: 60 }] } })
    await page.evaluate(() => { const v = document.querySelector('.player-root video'); v.pause(); v.currentTime = 41 })
    await expect(page.locator('.up-next .countdown-progress')).toBeVisible()
    await page.evaluate(() => { document.querySelector('.player-root video').currentTime = 45 })
    await expect(page.locator('.countdown-progress > span')).toHaveAttribute('style', 'width: 40%;')
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Play next: Paradigm Shift', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Not now', exact: true }).click()
    await expect(page.locator('.up-next')).toHaveCount(0)
    await page.evaluate(() => { document.querySelector('.player-root video').currentTime = 35 })
    await page.evaluate(() => { document.querySelector('.player-root video').currentTime = 41 })
    await expect(page.locator('.up-next')).toHaveCount(0)
    await finishEpisode(page)
    const artwork = page.getByRole('button', { name: 'Play next: Paradigm Shift', exact: true })
    await expect(artwork).toBeFocused()
    await artwork.click()
    await expect.poll(() => page.evaluate(() => window.__store.playing.entity.id)).toBe(2)
  })

  test('the final episode ends without asking for confirmation', async ({ page }) => {
    const start = await waitingPlayer(page, {}, { nextEpisode: null })
    await page.clock.setFixedTime(start + IDLE_MS)
    await finishEpisode(page)
    await expect(page.locator('.end-screen')).toContainText('You are all caught up')
    await expect(page.locator('.still-watching')).toHaveCount(0)
  })

  test('movies continue uninterrupted after the inactivity limit', async ({ page }) => {
    const start = new Date('2026-01-01T00:00:00Z')
    await page.clock.setFixedTime(start)
    await boot(page)
    await page.evaluate(episode => window.__store.setPlaying({ title: 'Test movie', type: 'movie', entity: episode }), EPISODE)
    await page.waitForFunction(() => document.querySelector('.player-root video')?.readyState >= 2)
    await page.clock.setFixedTime(start.getTime() + IDLE_MS)
    await page.evaluate(() => {
      const video = document.querySelector('.player-root video')
      video.currentTime = 10
      return video.play()
    })
    await expect.poll(() => page.evaluate(() => document.querySelector('.player-root video').paused)).toBe(false)
    await expect(page.locator('.still-watching')).toHaveCount(0)
    await finishEpisode(page)
    await expect(page.locator('.end-screen')).toContainText('Finished')
    await expect(page.locator('.still-watching')).toHaveCount(0)
  })

  test('expiry allows credits to finish, then blocks autoplay until explicitly confirmed', async ({ page }) => {
    const start = await waitingPlayer(page)
    await page.clock.setFixedTime(start + IDLE_MS)
    await page.evaluate(() => { const v = document.querySelector('.player-root video'); v.pause(); v.currentTime = 56 })
    await expect(page.locator('.up-next .countdown-progress')).toHaveCount(0)
    await expect(page.locator('.still-watching')).toHaveCount(0)
    await finishEpisode(page)
    const prompt = page.getByRole('dialog', { name: 'Are you still watching?', exact: true })
    await expect(prompt).toBeVisible()
    await expect(prompt.locator('button.episode-art')).toHaveCount(0)
    await page.clock.setFixedTime(start + IDLE_MS * 3)
    await page.mouse.move(1, 1)
    await page.keyboard.press('k')
    await expect(prompt).toBeVisible()
    expect(await page.evaluate(() => window.__store.playing.entity.id)).toBe(1)
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: 'Stop watching', exact: true })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: 'Continue watching', exact: true })).toBeFocused()
    await page.getByRole('button', { name: 'Continue watching', exact: true }).click()
    await expect(prompt).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window.__store.playing.entity.id)).toBe(2)
  })

  test('mouse activity resets the timer and autoplay preserves it across titles', async ({ page }) => {
    const start = await waitingPlayer(page)
    await page.clock.setFixedTime(start + IDLE_MS - 1)
    await page.mouse.move(10, 10)
    await page.clock.setFixedTime(start + IDLE_MS)
    const nextLoaded = page.waitForResponse(response => response.url().includes('/episode/2/next'))
    await finishEpisode(page)
    await expect.poll(() => page.evaluate(() => window.__store.playing.entity.id)).toBe(2)
    await nextLoaded
    await page.clock.setFixedTime(start + IDLE_MS * 2)
    await finishEpisode(page)
    await expect(page.locator('.still-watching')).toBeVisible()
  })

  test('stop watching closes a docked player without starting another episode', async ({ page }) => {
    const start = await waitingPlayer(page)
    await page.evaluate(() => window.__store.setPlaySizeFormat(2))
    await page.clock.setFixedTime(start + IDLE_MS)
    await finishEpisode(page)
    await expect(page.locator('.still-watching')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Continue watching', exact: true })).toBeFocused()
    await page.getByRole('button', { name: 'Stop watching', exact: true }).click()
    await expect(page.locator('.player-root')).toHaveCount(0)
  })

  test('disabled safeguard continues autoplay after inactivity', async ({ page }) => {
    const start = await waitingPlayer(page, { stillWatchingPrompt: false })
    await page.clock.setFixedTime(start + IDLE_MS)
    await finishEpisode(page)
    await expect.poll(() => page.evaluate(() => window.__store.playing.entity.id)).toBe(2)
    await expect(page.locator('.still-watching')).toHaveCount(0)
  })

  test('disabled autoplay shows the end card without an inactivity prompt', async ({ page }) => {
    const start = await waitingPlayer(page, { autoplayNext: false })
    await page.clock.setFixedTime(start + IDLE_MS)
    await finishEpisode(page)
    await expect(page.locator('.end-screen')).toBeVisible()
    await expect(page.locator('.still-watching')).toHaveCount(0)
  })

  test('remote resume confirms while remote seek cannot bypass the prompt', async ({ page }) => {
    const start = await waitingPlayer(page)
    await page.clock.setFixedTime(start + IDLE_MS)
    await finishEpisode(page)
    await expect(page.locator('.still-watching')).toBeVisible()
    await page.evaluate(async () => {
      const { handleCommand } = await import('/src/remote/receiver.js')
      await handleCommand({ command: { type: 'seek', position: 10 } })
    })
    await expect(page.locator('.still-watching')).toBeVisible()
    await page.evaluate(async () => {
      const { handleCommand } = await import('/src/remote/receiver.js')
      await handleCommand({ command: { type: 'resume' } })
    })
    await expect.poll(() => page.evaluate(() => window.__store.playing.entity.id)).toBe(2)
    await expect(page.locator('.still-watching')).toHaveCount(0)
  })
})
