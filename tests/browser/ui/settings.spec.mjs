import { test, expect } from '@playwright/test'
import { account } from './accounts.mjs'
const API = 'http://oblecto.test'
const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': '*', 'access-control-allow-headers': '*' }
const reply = (route, body, status = 200) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(body) })
const config = () => ({
  indexer: { runAtBoot: false }, cleaner: { runAtBoot: false }, files: { doHash: false }, fileExtensions: { video: ['mkv'] },
  assets: { showPosterLocation: '/shows', episodeBannerLocation: '/episodes', moviePosterLocation: '/posters', movieFanartLocation: '/fanart' },
  artwork: Object.fromEntries(['poster', 'fanart', 'banner'].map(key => [key, { small: 100, medium: 300, large: 800 }])),
  themoviedb: { key: 'saved-key' }, tvdb: { key: '' }, 'fanart.tv': { key: '' },
  movies: { directories: [{ path: '/movies' }], movieIdentifiers: [], movieUpdaters: [] },
  tvshows: { directories: [], seriesIdentifiers: [], episodeIdentifiers: [], seriesUpdaters: [], episodeUpdaters: [] },
  jellyfin: { enabled: true, port: 8096, host: '0.0.0.0', serverName: 'Oblecto', loginDisclaimer: '', customCss: '' }
})
async function boot (page, path, handle = () => false) {
  await page.route('**oblecto.test/**', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    const url = new URL(route.request().url())
    if (await handle(route, url)) return
    if (url.pathname === '/api/v1/me') return reply(route, account())
    if (url.pathname === '/api/v1/status/seedbox') return reply(route, { queue: { idle: true, length: 0, running: 0 } })
    if (url.pathname === '/api/v1/settings') return reply(route, config())
    if (url.pathname === '/api/v1/system/capabilities') return reply(route, { movies: { identifiers: ['tmdb'], updaters: ['tmdb'] }, tvshows: { seriesIdentifiers: ['tvdb'], episodeIdentifiers: ['tvdb'], seriesUpdaters: ['tvdb'], episodeUpdaters: ['tvdb'] } })
    return reply(route, [])
  })
  await page.addInitScript(api => { localStorage.setItem('oblecto.host', api); localStorage.setItem('oblecto.accessToken', 'test-token') }, API)
  await page.goto(path)
}

test.describe('@desktop settings', () => {
  test('blocks editing while loading and retries failed loads', async ({ page }) => {
    let held
    let failed = true
    await boot(page, '/settings/indexer', async (route, url) => {
      if (url.pathname !== '/api/v1/settings') return false
      if (failed) { held = route; return true }
      return false
    })
    const control = page.getByLabel('Run indexer on startup')
    await expect(control).toBeDisabled()
    await expect.poll(() => Boolean(held)).toBe(true)
    await reply(held, { error: 'Unavailable' }, 503)
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
    await expect(control).toBeDisabled()
    failed = false
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(control).toBeEnabled()
  })
  test('serializes rapid edits and retains only changed fields', async ({ page }) => {
    const pending = []
    const bodies = []
    await boot(page, '/settings/indexer', async route => {
      if (route.request().method() !== 'PATCH') return false
      bodies.push(route.request().postDataJSON()); pending.push(route); return true
    })
    await page.getByLabel('Run indexer on startup').check()
    await expect.poll(() => pending.length).toBe(1)
    await page.getByLabel('Run cleaner on startup').check()
    expect(pending.length).toBe(1)
    await reply(pending[0], config())
    await expect.poll(() => pending.length).toBe(2)
    expect(bodies[0]).toEqual({ indexer: { runAtBoot: true } })
    expect(bodies[1]).toEqual({ cleaner: { runAtBoot: true } })
    await reply(pending[1], config())
    await expect(page.getByText('Saved', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Revert', exact: true })).toHaveCount(0)
  })
  test('keeps failures editable, warns before leaving, retries and reverts', async ({ page }) => {
    let fail = true
    await boot(page, '/settings/indexer', async route => {
      if (route.request().method() !== 'PATCH') return false
      await reply(route, fail ? { error: 'Disk full' } : config(), fail ? 500 : 200); return true
    })
    const checkbox = page.getByLabel('Run indexer on startup')
    await checkbox.check()
    await expect(page.getByText('Could not save: Disk full')).toBeVisible()
    await page.getByRole('link', { name: 'Artwork', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.getByRole('button', { name: 'Revert', exact: true }).click()
    await expect(checkbox).not.toBeChecked()
    await checkbox.check()
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
    fail = false
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  })
  test('validates widths, searches fields, and opens advanced settings', async ({ page }) => {
    let saves = 0
    await boot(page, '/settings/artwork', async route => {
      if (route.request().method() === 'PATCH') { saves++; await reply(route, config()); return true }
      return false
    })
    const width = page.getByLabel('Small poster width')
    await width.fill('-1'); await width.blur()
    await expect(width).toHaveAttribute('aria-invalid', 'true')
    expect(saves).toBe(0)
    await page.getByRole('button', { name: 'Revert', exact: true }).click()
    await page.getByRole('searchbox', { name: 'Find a setting' }).fill('series identifiers')
    await page.locator('.settings-search-results').getByRole('link', { name: 'Series identifiers', exact: true }).click()
    await expect(page.locator('#setting-tvshows-seriesIdentifiers')).toBeFocused()
    await expect(page.locator('details[open]')).toHaveCount(1)
  })
  test('edits how Jellyfin apps reach and show the server', async ({ page }) => {
    const bodies = []
    await boot(page, '/settings/jellyfin', async route => {
      if (route.request().method() !== 'PATCH') return false
      bodies.push(route.request().postDataJSON()); await reply(route, config()); return true
    })
    const name = page.getByLabel('Server name')
    await expect(name).toHaveValue('Oblecto')
    // A switch saves at once, and only itself
    await page.getByLabel('Let Jellyfin apps connect').uncheck()
    await expect.poll(() => bodies.length).toBe(1)
    expect(bodies[0]).toEqual({ jellyfin: { enabled: false } })
    // Text is checked on leaving the field and saved with Save changes
    await name.fill('   '); await name.blur()
    await expect(name).toHaveAttribute('aria-invalid', 'true')
    await name.fill('Den'); await name.blur()
    await page.getByLabel('Text under the sign-in form').fill('Family only.')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect.poll(() => bodies.length).toBe(2)
    expect(bodies[1]).toEqual({ jellyfin: { serverName: 'Den', loginDisclaimer: 'Family only.' } })
    await page.getByRole('searchbox', { name: 'Find a setting' }).fill('jellyfin css')
    await page.locator('.settings-search-results').getByRole('link', { name: 'Custom CSS for the Jellyfin web client', exact: true }).click()
    await expect(page.locator('#setting-jellyfin-customCss')).toBeFocused()
  })
  test('masks provider keys and tests saved credentials', async ({ page }) => {
    await boot(page, '/settings/metadata', async (route, url) => {
      if (url.pathname.endsWith('/themoviedb/test')) { await reply(route, { ok: true, message: 'Connection successful using the saved key.' }); return true }
      return false
    })
    const key = page.getByLabel('TMDB API key')
    await expect(key).toHaveValue('saved-key')
    await expect(key).toHaveAttribute('type', 'password')
    await page.getByRole('button', { name: 'Reveal TMDB key' }).click()
    await expect(key).toHaveAttribute('type', 'text')
    await page.getByRole('button', { name: 'Test TMDB connection' }).click()
    await expect(page.getByText('Connection successful using the saved key.')).toBeVisible()
  })
  test('overview retains successful sections and marks job data stale on failure', async ({ page }) => {
    let jobsFail = false
    let problemsFail = true
    const job = { id: 'cached', action: 'scan', target: 'movies', state: 'running', createdAt: new Date().toISOString(), total: 2, completed: 1, failed: 0 }
    await boot(page, '/settings', async (route, url) => {
      if (url.pathname === '/api/v1/system/maintenance/jobs') { await reply(route, jobsFail ? {} : [job], jobsFail ? 503 : 200); return true }
      if (url.pathname === '/files/problematic') { await reply(route, problemsFail ? {} : [], problemsFail ? 503 : 200); return true }
      return false
    })
    await expect(page.getByText('1 movie folder · 0 TV show folders')).toBeVisible()
    await expect(page.getByText('Library scan · Movies', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Retry problem files' })).toBeVisible()
    problemsFail = false
    await page.getByRole('button', { name: 'Retry problem files' }).click()
    await expect(page.getByText('No problem files need attention.')).toBeVisible()
    jobsFail = true
    await expect(page.getByText(/Displayed jobs may be out of date/)).toBeVisible({ timeout: 6000 })
    await expect(page.getByText('Library scan · Movies', { exact: true })).toBeVisible()
  })
  test('seedbox status can be retried and shows errors from before the page opened', async ({ page }) => {
    let unavailable = true
    await boot(page, '/settings/seedboxes', async (route, url) => {
      if (url.pathname !== '/api/v1/status/seedbox') return false
      if (unavailable) await reply(route, { error: 'Unavailable' }, 503)
      else await reply(route, {
        queue: { idle: true, length: 0, running: 0 },
        recentErrors: [{ seedbox: 'Remote archive', at: '2026-01-15T10:30:00Z', message: 'Could not list /movies: Permission denied' }]
      })
      return true
    })
    await expect(page.getByText('Could not load import status: Unavailable')).toBeVisible()
    unavailable = false
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    const failure = page.getByRole('listitem').filter({ hasText: 'Remote archive' })
    await expect(failure).toContainText('Could not list /movies: Permission denied')
    await expect(page.getByText('Could not load import status: Unavailable')).toHaveCount(0)
  })

  test('shows a rejected seedbox login on test and save until the password is corrected', async ({ page }) => {
    const saved = { name: 'Archive', enabled: true, storageDriver: 'ssh', storageDriverOptions: { host: 'archive.example', username: 'operator', password: 'wrong' } }
    const writes = []
    const attempts = []
    await boot(page, '/settings/seedboxes', async (route, url) => {
      if (url.pathname === '/api/v1/status/seedbox') {
        await reply(route, { queue: { idle: true, length: 0, running: 0 }, setupErrors: { Archive: 'Login rejected. Check the seedbox username and password.' }, recentErrors: [] })
        return true
      }
      if (url.pathname === '/api/v1/settings/seedboxes') { await reply(route, [saved]); return true }
      if (url.pathname === '/api/v1/settings/seedboxes/test') {
        const { storageDriverOptions } = route.request().postDataJSON()
        attempts.push(storageDriverOptions.password)
        if (storageDriverOptions.password === 'correct') await reply(route, { success: true })
        else await reply(route, { error: 'Login rejected. Check the seedbox username and password.' }, 422)
        return true
      }
      if (url.pathname !== '/api/v1/settings' || route.request().method() !== 'PATCH') return false
      writes.push(route.request().postDataJSON())
      await reply(route, {})
      return true
    })
    await expect(page.getByRole('row').filter({ hasText: 'archive.example' })).toContainText('Login rejected')
    await page.getByRole('button', { name: 'Edit Archive' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Test connection' }).click()
    await expect(dialog.getByText(/Login rejected/)).toBeVisible()
    await dialog.getByRole('button', { name: 'Save changes' }).click()
    await expect.poll(() => attempts.length).toBe(2)
    await expect(dialog.getByText(/Login rejected/)).toBeVisible()
    expect(writes).toEqual([])
    await dialog.getByLabel('Password').fill('correct')
    await dialog.getByRole('button', { name: 'Save changes' }).click()
    await expect(dialog).toHaveCount(0)
    expect(attempts).toEqual(['wrong', 'wrong', 'correct'])
    expect(writes[0].seedboxes[0].storageDriverOptions.password).toBe('correct')
  })

  test('seedbox save failure keeps the dialog draft available for retry', async ({ page }) => {
    let fail = true
    await boot(page, '/settings/seedboxes', async (route, url) => {
      if (url.pathname === '/api/v1/settings/seedboxes/test') { await reply(route, { success: true }); return true }
      if (url.pathname !== '/api/v1/settings' || route.request().method() !== 'PATCH') return false
      await reply(route, fail ? { error: 'Disk full' } : {}, fail ? 500 : 200)
      return true
    })
    await page.getByRole('button', { name: 'Add seedbox', exact: true }).click()
    await page.getByLabel('Name', { exact: true }).fill('My downloads')
    await page.getByLabel('Host', { exact: true }).fill('downloads.example')
    await page.getByRole('dialog').getByRole('button', { name: 'Add seedbox', exact: true }).click()
    await expect(page.getByRole('dialog').getByText('Could not save seedbox settings: Disk full')).toBeVisible()
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('My downloads')
    fail = false
    await page.getByRole('dialog').getByRole('button', { name: 'Add seedbox', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('cell', { name: 'My downloads', exact: true })).toBeVisible()
  })
  test('overview links to setup and maintenance keeps job progress across reloads', async ({ page }) => {
    const job = { id: '1', action: 'scan', target: 'series', state: 'running', createdAt: new Date().toISOString(), total: 4, completed: 1, failed: 0 }
    await boot(page, '/settings', async (route, url) => {
      if (url.pathname === '/api/v1/system/maintenance/jobs') { await reply(route, [job]); return true }
      return false
    })
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible()
    await expect(page.getByText('1 movie folder · 0 TV show folders')).toBeVisible()
    await page.screenshot({ path: '/tmp/oblecto-settings-overview.png' })
    await page.getByRole('link', { name: 'Run maintenance', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Scan TV shows' })).toBeDisabled()
    await page.reload()
    await expect(page.getByRole('button', { name: 'Scan TV shows' })).toBeDisabled()
    job.state = 'completed'; job.finishedAt = new Date().toISOString(); job.completed = 4
    await expect(page.getByRole('button', { name: 'Scan TV shows' })).toBeEnabled({ timeout: 6000 })
    await expect(page.getByText(/4 completed, 0 failed/)).toBeVisible()
  })
})

test('@phone settings section menu and search fit the viewport', async ({ page }) => {
  await boot(page, '/settings')
  await page.getByRole('button', { name: /^Settings sections:/ }).click()
  const menu = page.getByRole('dialog', { name: 'Settings sections' })
  await expect(menu.getByLabel('Find a setting')).not.toBeFocused()
  await menu.getByRole('link', { name: 'Artwork', exact: true }).click()
  await expect(menu).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Artwork', exact: true })).toBeVisible()
  await expect(page.getByLabel('Small poster width')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: '/tmp/oblecto-settings-phone.png' })
})

test('@desktop @phone storage usage compares local files and drills into a series', async ({ page, isMobile }) => {
  const gib = 1024 ** 3
  const show = { id: 8, title: 'Northern Lights', files: 2, bytes: 3 * gib, missingSize: 1 }
  const episode = { id: 31, title: 'First Light', seriesName: show.title, season: '1', episode: '2', files: 1, bytes: gib, missingSize: 0 }
  let failMovies = true
  await boot(page, '/settings', async (route, url) => {
    const prefix = '/api/v1/libraries/storage'
    if (!url.pathname.startsWith(prefix)) return false
    if (url.pathname === prefix) await reply(route, { categories: [
      { category: 'episodes', bytes: 3 * gib, files: 2, missingSize: 1 },
      { category: 'movies', bytes: gib, files: 1, missingSize: 0 }
    ] })
    else if (url.pathname.endsWith('/series')) await reply(route, { items: [show], nextOffset: null })
    else if (url.pathname.endsWith('/episodes')) {
      const match = url.searchParams.get('seriesId') === '8' && !url.searchParams.get('q')
      await reply(route, { items: match ? [episode] : [], nextOffset: null })
    } else if (failMovies) {
      await reply(route, {}, 503)
      failMovies = false
    } else await reply(route, { items: [{ id: 42, title: 'Mirage', files: 1, bytes: gib, missingSize: 0 }], nextOffset: null })
    return true
  })
  if (isMobile) await page.getByRole('button', { name: /^Settings sections:/ }).click()
  await page.getByRole('link', { name: 'Storage usage', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Storage usage' })).toBeVisible()
  await expect(page.getByText('4 GiB', { exact: true })).toBeVisible()
  await expect(page.getByText('2 files · 75% of known storage')).toBeVisible()
  await expect(page.getByText('1 file has no recorded size.')).toBeVisible()
  await page.getByRole('button', { name: 'View episodes of Northern Lights' }).click()
  await expect(page.getByRole('link', { name: 'First Light' })).toHaveAttribute('href', '/episode/31')
  await page.getByRole('searchbox', { name: 'Search episodes' }).fill('absent')
  await expect(page.getByText('No matching titles.')).toBeVisible()
  await page.getByRole('button', { name: 'Movies', exact: true }).click()
  await page.getByRole('button', { name: 'Retry titles' }).click()
  await expect(page.getByRole('link', { name: 'Mirage' })).toHaveAttribute('href', '/movie/42')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('@desktop @phone artwork preferences validate and save separately from image widths', async ({ page }) => {
  const updates = []
  await boot(page, '/settings/artwork', async route => {
    if (route.request().method() !== 'PATCH') return false
    updates.push(route.request().postDataJSON())
    await reply(route, config())
    return true
  })
  const field = page.getByLabel('Preferred artwork languages')
  await expect(field).toHaveValue('en')
  await field.fill('fr, FR')
  await field.blur()
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await field.fill('fr-CA, de')
  await field.blur()
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect.poll(() => updates.length).toBe(1)
  await page.getByText('Allow other languages as a last resort').click()
  await expect.poll(() => updates.length).toBe(2)
  expect(updates).toEqual([{ artwork: { languages: ['fr-CA', 'de'] } }, { artwork: { allowOtherLanguages: true } }])
  await expect(page.getByLabel('TV show fanart folder')).toBeEnabled()
})
