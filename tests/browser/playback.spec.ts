/// <reference lib="dom" />
import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
test.beforeEach(async ({ page, request }) => { await request.post('/debug/encoder', { data: { mode: 'segment' } }); await page.goto('/'); await page.waitForFunction(() => (window as any).ready); });
test.afterEach(async ({ page }) => { await page.evaluate(() => (window as any).controller.destroy()); });
test('original playback starts, seeks, resumes and cleans up', async ({ page, request }) => {
    await page.click('#start');
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 0.2);
    await expect.poll(async () => {
        const sessions = await (await request.get('/debug')).json();
        return sessions[0]?.timings.firstPlaybackMs;
    }).toBeGreaterThan(0);
    await page.evaluate(() => { const video = document.querySelector('video')!; video.pause(); video.currentTime = 10; });
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.currentTime)).toBeCloseTo(10, 0);
    await page.evaluate(() => document.querySelector('video')!.play());
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 10.2);
    await page.click('#stop');
    await expect.poll(async () => (await request.get('/debug')).json()).toEqual([]);
});
test('Auto uses a compatible original with bandwidth to spare and falls back to HLS', async ({ page }) => {
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'connection', { configurable: true, value: { downlink: 20, saveData: false } });
        return (window as any).start('auto', 0, false);
    });
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 0.2);
    expect(await page.evaluate(() => (window as any).controller.session.method)).toBe('direct');
    await page.evaluate(() => (window as any).controller.fallback());
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 1);
    expect(await page.evaluate(() => (window as any).controller.session.method)).toBe('transcode');
    await expect(page.locator('#error')).toHaveText('');
});
async function startAutoCopy(page: Page, request: APIRequestContext): Promise<void> {
    await request.post('/debug/encoder', { data: { mode: 'adaptive' } });
    await request.post('/debug/prepare');
    await page.evaluate(async () => {
        const video = document.querySelector('video')!;
        const controller = (window as any).controller;
        const session = await controller.open(1, {
            quality: 'auto', position: 5, capabilities: { containers: [], directPlayBitrate: 50000000 }
        });
        if (session) controller.attach(video);
    });
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 5.2);
    expect(await page.evaluate(() => (window as any).controller.session.method)).toBe('remux');
}
test('Auto falls back from prepared video copy to adaptive HLS after a decoder error', async ({ page, request }) => {
    await startAutoCopy(page, request);
    await page.evaluate(() => document.querySelector('video')!.dispatchEvent(new Event('error')));
    await page.waitForFunction(() => (window as any).controller.session?.method === 'transcode' &&
        document.querySelector('video')!.currentTime > 6);
    expect(await page.evaluate(() => (window as any).controller.session.revision)).toBe(2);
    await expect(page.locator('#error')).toHaveText('');
});
test('Auto switches a slow video-copy stream to adaptive HLS at the current position', async ({ page, request, browserName }) => {
    test.skip(browserName !== 'chromium', 'Exercises hls.js fragment timings');
    await page.route('**/source-*.ts?*', async route => {
        if (!new URL(route.request().url()).pathname.endsWith('/source-0.ts'))
            await new Promise(resolve => setTimeout(resolve, 4300));
        await route.continue();
    });
    await startAutoCopy(page, request);
    await page.waitForFunction(() => (window as any).controller.session?.method === 'transcode');
    const session = await page.evaluate(() => (window as any).controller.session);
    expect(session.revision).toBe(2);
    expect(session.position).toBeGreaterThan(7);
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 9);
    await expect(page.locator('#error')).toHaveText('');
});
test('Auto keeps HLS when data saving is enabled', async ({ page }) => {
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'connection', { configurable: true, value: { downlink: 20, saveData: true } });
        return (window as any).start('auto', 0, false);
    });
    expect(await page.evaluate(() => (window as any).controller.session.method)).toBe('transcode');
});
test('adaptive playback seeks across qualities without resetting absolute position', async ({ page }) => {
    await page.evaluate(() => (window as any).start('auto', 5));
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 5.2);
    await page.evaluate(() => { const video = document.querySelector('video')!; video.currentTime = 13; });
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 13.2);
    await page.evaluate(() => (window as any).start(360, 8));
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 8.2 && document.querySelector('video')!.currentTime < 12);
    await expect(page.locator('#error')).toHaveText('');
});
test('adaptive HLS resumes just before a segment boundary and plays through the next segment', async ({ page, request }) => {
    await request.post('/debug/encoder', { data: { mode: 'adaptive' } });
    await page.evaluate(() => (window as any).start('auto', 23.86));
    await page.waitForFunction(() => (window as any).playbackState.error || document.querySelector('video')!.currentTime > 26);
    await expect(page.locator('#error')).toHaveText('');
    expect(await page.evaluate(() => (window as any).controller.session.method)).toBe('transcode');
});
test('rapid source changes discard obsolete sessions', async ({ page, request }) => {
    await page.evaluate(async () => { await Promise.all([(window as any).start('auto', 0), (window as any).start(360, 8)]); });
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 8.2);
    await expect.poll(async () => ((await request.get('/debug')).json()).then((sessions: unknown[]) => sessions.length)).toBe(1);
});
test('media failures stop retrying and expose an actionable error', async ({ page }) => {
    await page.route('**/*.ts?*', route => route.abort());
    await page.evaluate(() => (window as any).start('auto', 0));
    await expect(page.locator('#error')).not.toHaveText('', { timeout: 25000 });
    await page.unroute('**/*.ts?*');
    await page.evaluate(() => (window as any).controller.retry());
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 0.2);
});

for (const mode of ['adaptive', 'segment', 'window']) {
    test(`${mode}: Auto starts at zero and releases its startup quality cap`, async ({ page, request }) => {
        await request.post('/debug/encoder', { data: { mode } });
        const release = Promise.withResolvers<void>();
        await page.route('**/*-1.ts?*', async route => { await release.promise; await route.continue(); });
        try {
            await page.evaluate(() => (window as any).start('auto', 0));
            await page.waitForFunction(() => document.querySelector('video')!.currentTime > 0.1);
            expect(await page.evaluate(() => (window as any).controller.hls?.autoLevelCapping ?? 0)).toBe(0);
        } finally { release.resolve(); }
        await page.waitForFunction(() => document.querySelector('video')!.currentTime > 2);
        await expect.poll(() => page.evaluate(() => (window as any).controller.hls?.autoLevelCapping ?? -1)).toBe(-1);
        await expect(page.locator('#error')).toHaveText('');
    });
}

for (const mode of ['adaptive', 'segment', 'window']) {
    for (const mbps of [0.75, 1.5, 3, 10]) {
        test(`${mode}: adaptive playback sustains ${mbps} Mbps with 100ms latency`, async ({ page, request, browserName }) => {
            test.skip(browserName !== 'chromium', 'Chromium CDP provides deterministic bandwidth emulation');
            test.setTimeout(45000);
            await request.post('/debug/encoder', { data: { mode } });
            const network = await page.context().newCDPSession(page);
            await network.send('Network.enable');
            await network.send('Network.emulateNetworkConditions', { offline: false, latency: 100, downloadThroughput: mbps * 1e6 / 8, uploadThroughput: 1e6 / 8 });
            await page.evaluate(() => (window as any).start('auto', 0));
            await page.waitForFunction(() => document.querySelector('video')!.currentTime > 8, null, { timeout: 30000 });
            const metrics = await page.evaluate(() => ({
                startupMs: (window as any).controller.firstPlaybackMs,
                rebufferMs: (window as any).controller.telemetry.rebufferDurationMs,
                level: (window as any).controller.hls.currentLevel,
                heights: (window as any).controller.hls.levels.map((level: any) => level.height)
            }));
            expect(metrics.startupMs).toBeGreaterThan(0);
            expect(metrics.startupMs).toBeLessThan(15000);
            expect(metrics.rebufferMs).toBeLessThan(2000);
            expect(metrics.heights[0]).toBe(240);
            await expect(page.locator('#error')).toHaveText('');
            await network.detach();
        });
    }
}
test('Auto responds to a bandwidth drop without restarting the session', async ({ page, browserName, request }) => {
    await request.post('/debug/encoder', { data: { mode: 'adaptive' } });
    test.skip(browserName !== 'chromium', 'Chromium CDP provides deterministic bandwidth emulation');
    test.setTimeout(90000);
    const network = await page.context().newCDPSession(page); await network.send('Network.enable');
    const profile = (mbps: number) => ({ offline: false, latency: 100, downloadThroughput: mbps * 1e6 / 8, uploadThroughput: 1e6 / 8 });
    await network.send('Network.emulateNetworkConditions', profile(3));
    await page.evaluate(() => (window as any).start('auto', 0));
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 10);
    const id = await page.evaluate(() => (window as any).controller.session.sessionId);
    await network.send('Network.emulateNetworkConditions', profile(0.75));
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 35, null, { timeout: 60000 });
    expect(await page.evaluate(() => (window as any).controller.session.sessionId)).toBe(id);
    await expect(page.locator('#error')).toHaveText('');
    await network.detach();
});
