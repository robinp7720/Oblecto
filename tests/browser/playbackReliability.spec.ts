/// <reference lib="dom" />
import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
    await page.clock.install();
    await page.goto('/');
    await page.waitForFunction(() => (window as any).ready);
});
test.afterEach(async ({ page }) => {
    await page.evaluate(() => (window as any).controller.destroy());
});

test('the production client waits for cold creation and reconfiguration', async ({ page }) => {
    await page.route('**/playback/sessions{,/*}', async route => {
        if (['POST', 'PATCH'].includes(route.request().method()))
            await new Promise(resolve => setTimeout(resolve, 1300));
        await route.continue();
    });
    const revisions = await page.evaluate(async () => {
        const { controller } = window as any;
        const first = await controller.open(1, {});
        const next = await controller.open(1, { position: 10 });
        return [first?.revision, next?.revision];
    });
    expect(revisions).toEqual([1, 2]);
});

test('a later source can start while an obsolete request is still blocked', async ({ page }) => {
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let requests = 0;
    await page.route('**/playback/sessions', async route => {
        if (++requests === 1) {
            pending.resolve();
            await release.promise;
            await route.abort();
        } else await route.continue();
    });
    try {
        await page.evaluate(() => { void (window as any).controller.open(1, {}); });
        await pending.promise;
        await page.evaluate(() => { void (window as any).controller.open(2, {}); });
        await expect.poll(() => page.evaluate(() => (window as any).controller.fileId), { timeout: 3000 }).toBe(2);
        await expect(page.locator('#error')).toHaveText('');
    } finally { release.resolve(); }
});

test('a lost PATCH reply reconciles the committed revision without a second mutation', async ({ page }) => {
    let patches = 0;
    await page.route('**/playback/sessions/*', async route => {
        if (route.request().method() !== 'PATCH') return route.continue();
        patches++;
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.abort('failed');
    });
    const revision = await page.evaluate(async () => {
        const { controller } = window as any;
        await controller.open(1, {});
        return (await controller.open(1, { position: 10 }))?.revision;
    });
    expect(revision).toBe(2);
    expect(patches).toBe(1);
});

test('blocked autoplay waits for a gesture without switching the source to HLS', async ({ page }) => {
    await page.evaluate(() => {
        const video = document.querySelector('video')!;
        video.play = async () => { throw new DOMException('Gesture required', 'NotAllowedError'); };
        return (window as any).start();
    });
    await page.waitForFunction(() => (window as any).playbackState.blocked);
    await page.clock.runFor(16000);
    await page.evaluate(() => {
        const video = document.querySelector('video')!;
        video.play = HTMLMediaElement.prototype.play;
        return video.play();
    });
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 0.1);
    expect(await page.evaluate(() => (window as any).controller.session)).toMatchObject({ method: 'direct', revision: 1 });
    await expect(page.locator('#error')).toHaveText('');
});

test('a terminal failure before metadata reports once without overwriting resume', async ({ page, request }) => {
    const reports: unknown[] = [];
    page.on('request', req => {
        if (req.url().endsWith('/progress')) reports.push(req.postDataJSON());
    });
    await page.evaluate(async () => {
        const { controller } = window as any;
        await controller.open(1, { position: 17 });
        controller.attach(document.querySelector('video'));
        controller.fail('No metadata');
        await controller.closing;
    });
    await page.clock.fastForward(60000);
    expect(reports).toEqual([{ revision: 1, failed: true }]);
    expect(await (await request.get('/debug')).json()).toEqual([]);
    await page.evaluate(() => (window as any).controller.retry());
    await page.waitForFunction(() => document.querySelector('video')!.currentTime > 17.1);
});
