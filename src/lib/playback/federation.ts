import tls from 'node:tls';
import { promises as fs } from 'node:fs';
import {privateDecrypt,
    publicEncrypt,
    randomBytes,
    randomUUID} from 'node:crypto';
import { Writable } from 'node:stream';
import type { Request, Response } from 'express';
import type Oblecto from '../oblecto/index.js';
import { File } from '../../models/file.js';
import { PlaybackError } from './types.js';
import type { PlaybackOptions } from './types.js';
import type { PlaybackSession, RemotePlayback, RemoteResults } from './PlaybackService.js';

type Payload = {
    version?: number;
    clientId?: string;
    fileId?: string | number;
    sessionId?: string;
    options?: PlaybackOptions;
    revision?: number;
    asset?: string;
    method?: string;
    range?: string;
};
export { FramedPeer } from '../federation/frames.js';
import { FramedPeer } from '../federation/frames.js';
import type { Message } from '../federation/frames.js';
class RemoteResponse extends Writable {
    headers: Record<string, string | number> = {};
    headersSent = false;
    statusCode = 200;
    constructor(
        readonly peer: FramedPeer,
        readonly id: string
    ) {
        super();
    }
    setHeader(key: string, value: string | number): this {
        this.headers[key] = value;
        return this;
    }
    status(code: number): this {
        this.statusCode = code;
        return this;
    }
    type(value: string): this {
        return this.setHeader('Content-Type', value);
    }
    send(value: string): this {
        this.end(value);
        return this;
    }
    async flushHeaders(): Promise<void> {
        if (this.headersSent) return;
        this.headersSent = true;
        await this.peer.send({
            op: 'headers',
            id: this.id,
            status: this.statusCode,
            headers: this.headers
        });
    }
    _write(
        chunk: Buffer,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void
    ): void {
        void (async () => {
            await this.flushHeaders();
            for (let i = 0; i < chunk.length; i += 32768)
                await this.peer.send(
                    { op: 'data', id: this.id },
                    chunk.subarray(i, i + 32768)
                );
        })().then(() => callback(), callback);
    }
    _final(callback: (error?: Error | null) => void): void {
        void this.flushHeaders()
            .then(() => this.peer.send({ op: 'end', id: this.id }))
            .then(() => callback(), callback);
    }
}
export function acceptPlaybackPeer(
    oblecto: Oblecto,
    socket: tls.TLSSocket,
    onAuthenticated?: (clientId: string) => void,
    trackWork?: (task: Promise<void>) => void
): void {
    const owner = `peer:${randomUUID()}`;
    let challenge = '';
    let authenticated = false;
    let authenticating = false;
    let authenticatedClientId = '';
    let authenticatedKeyPath = '';
    const active = new Map<string, RemoteResponse>();
    const timer = setTimeout(() => socket.destroy(), 10000);
    const respondError = (message: Message, error: unknown) =>
        peer
            .send({
                id: message.id,
                op: 'error',
                code:
                    error instanceof PlaybackError
                        ? error.code
                        : 'REMOTE_UNAVAILABLE',
                message:
                    error instanceof PlaybackError
                        ? error.message
                        : 'Remote playback failed',
                status: error instanceof PlaybackError ? error.statusCode : 502
            })
            .catch(() => {});
    const peer = new FramedPeer(socket, async (message) => {
        const payload = (message.payload ?? {}) as Payload;
        if (!authenticated) {
            if (message.op === 'hello' && !authenticating) {
                if (payload.version !== 1) {
                    await respondError(
                        message,
                        new PlaybackError(
                            'REMOTE_PROTOCOL',
                            'Upgrade both federation peers to playback protocol 1',
                            426
                        )
                    );
                    socket.end();
                    return;
                }
                const client =
                    oblecto.config.federation.clients[payload.clientId ?? ''];
                if (!client || client.enabled === false || oblecto.config.federation.enable === false) {
                    socket.destroy();
                    return;
                }
                authenticating = true;
                authenticatedClientId = payload.clientId ?? '';
                authenticatedKeyPath = client.key;
                challenge = randomBytes(32).toString('hex');
                const key = await fs.readFile(client.key);
                await peer.send({
                    op: 'challenge',
                    payload: publicEncrypt(
                        key.toString(),
                        new Uint8Array(Buffer.from(challenge))
                    ).toString('base64')
                });
            } else if (
                message.op === 'authenticate' &&
                challenge &&
                message.payload === challenge
            ) {
                const currentClient = oblecto.config.federation.clients[authenticatedClientId];
                if (!currentClient || currentClient.enabled === false || currentClient.key !== authenticatedKeyPath || oblecto.config.federation.enable === false) { socket.destroy(); return; }
                authenticated = true;
                onAuthenticated?.(authenticatedClientId);
                clearTimeout(timer);
                await peer.send({ op: 'authenticated' });
            } else socket.destroy();
            return;
        }
        if (message.op === 'cancel') {
            active.get(message.id!)?.destroy();
            return;
        }
        // Do not block the frame reader while streaming; it must continue accepting cancellation.
        const operation = (async () => {
            if (message.op === 'create') {
                const file = await File.findByPk(payload.fileId);
                if (!file || (file.host && file.host !== 'local'))
                    throw new PlaybackError(
                        'MEDIA_NOT_FOUND',
                        'Remote source is not local to this peer',
                        404
                    );
                if (socket.destroyed) throw new PlaybackError('REMOTE_UNAVAILABLE', 'Peer disconnected', 503);
                const s = await oblecto.playback.create(
                    file,
                    owner,
                    null,
                    payload.options
                );
                if (socket.destroyed) {
                    await oblecto.playback.stop(s);
                    return;
                }
                await peer.send({
                    op: 'result',
                    id: message.id,
                    payload: serialize(s)
                });
                return;
            }
            const session = oblecto.playback.get(
                String(payload.sessionId),
                owner
            );
            if (message.op === 'serve') {
                const response = new RemoteResponse(peer, message.id!);
                active.set(message.id!, response);
                response.on('error', () => {});
                const req = {
                    method: payload.method === 'HEAD' ? 'HEAD' : 'GET',
                    headers: { range: payload.range }
                } as Request;
                try {
                    await oblecto.playback.serve(
                        session,
                        Number(payload.revision),
                        String(payload.asset),
                        req,
                        response as unknown as Response
                    );
                } finally {
                    active.delete(message.id!);
                }
                return;
            }
            if (message.op === 'update')
                await oblecto.playback.update(
                    session,
                    payload.options ?? {},
                    Number(payload.revision)
                );
            else if (message.op === 'stop')
                await oblecto.playback.stop(session);
            else if (message.op === 'heartbeat') session.touch();
            else
                throw new PlaybackError(
                    'REMOTE_PROTOCOL',
                    'Unknown playback operation'
                );
            await peer.send({
                op: 'result',
                id: message.id,
                // Heartbeat and stop need only an acknowledgement. Older receivers
                // already ignore these payloads and read just the plan on update.
                payload: message.op === 'update' ? serialize(session, false) : undefined
            });
        })().catch((error) => respondError(message, error));
        trackWork?.(operation);
    });
    socket.on('error', () => {});
    socket.on('close', () => {
        clearTimeout(timer);
        for (const response of active.values()) response.destroy();
        for (const s of oblecto.playback.sessions.values())
            if (s.owner === owner) {
                const task = oblecto.playback.stop(s);
                if (trackWork) trackWork(task);
                else void task.catch(() => {});
            }
    });
}
const serialize = (s: PlaybackSession, includeMedia = true) => ({
    sessionId: s.sessionId,
    revision: s.revision,
    ...(includeMedia ? { media: { ...s.media, path: '' } } : {}),
    // The origin builds playlists and serves each segment. Copying its timeline
    // into control replies would overflow the frame header for long videos.
    plan: { ...s.plan, boundaries: [] }
});

export async function connectPlaybackPeer(
    oblecto: Oblecto,
    host: string
): Promise<RemotePlayback> {
    const config = oblecto.config.federation.servers[host];
    if (!config || config.enabled === false || oblecto.config.federation.enable === false)
        throw new PlaybackError(
            'REMOTE_UNAVAILABLE',
            'Federation peer is not configured',
            503
        );
    const socket = tls.connect({
        host: config.address,
        port: config.mediaPort,
        ca: [await fs.readFile(config.ca)],
        checkServerIdentity: (host, certificate) => {
            const error = tls.checkServerIdentity(host, certificate);
            if (error) return error;
            if (config.fingerprint && certificate.fingerprint256 !== config.fingerprint) return new Error('Peer certificate changed; pair again');
            return undefined;
        }
    });
    type Pending = {
        op: string;
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
        timer: NodeJS.Timeout;
        response?: Response;
        chunks?: Buffer[];
        playlist?: boolean;
        onFirstByte?: () => void;
        onTransfer?: () => void;
    };
    const requests = new Map<string, Pending>();
    let authenticated = false;
    let revision = 1;
    let readyResolve: () => void;
    let readyReject: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
    });
    const timeout = setTimeout(() => {
        readyReject(
            new PlaybackError(
                'REMOTE_TIMEOUT',
                'Federation authentication timed out',
                504
            )
        );
        socket.destroy();
    }, 10000);
    const failure = () => {
        clearTimeout(timeout);
        const error = new PlaybackError(
            'REMOTE_UNAVAILABLE',
            'Federation connection closed',
            502
        );
        readyReject(error);
        for (const pending of requests.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        requests.clear();
    };
    socket.on('error', failure);
    socket.on('close', failure);
    const peer = new FramedPeer(socket, async (message, bytes) => {
        if (!authenticated) {
            if (message.op === 'challenge') {
                const key = await fs.readFile(oblecto.config.federation.key);
                await peer.send({
                    op: 'authenticate',
                    payload: privateDecrypt(
                        key.toString(),
                        new Uint8Array(
                            Buffer.from(String(message.payload), 'base64')
                        )
                    ).toString()
                });
            } else if (message.op === 'authenticated') {
                authenticated = true;
                clearTimeout(timeout);
                readyResolve();
            } else if (message.op === 'error') {
                readyReject(
                    new PlaybackError(
                        message.code!,
                        message.message!,
                        message.status
                    )
                );
                socket.destroy();
            }
            return;
        }
        const pending = requests.get(message.id!);
        if (!pending) return;
        pending.timer.refresh();
        if (message.op === 'headers' && pending.response) {
            pending.response.status(message.status ?? 200);
            const contentType = String(message.headers?.['Content-Type'] ?? '');
            pending.playlist = contentType.includes('mpegurl');
            if (pending.playlist) pending.chunks = [];
            for (const [key, value] of Object.entries(message.headers ?? {}))
                if (!pending.playlist || key.toLowerCase() !== 'content-length')
                    pending.response.setHeader(key, value);
        } else if (message.op === 'data' && pending.response) {
            if (bytes.length && !pending.playlist && pending.response.statusCode < 400) {
                pending.onFirstByte?.();
                pending.onFirstByte = undefined;
            }
            if (pending.playlist) pending.chunks!.push(bytes);
            else if (!pending.response.write(bytes))
                await new Promise<void>((resolve) => {
                    const done = () => {
                        pending.response!.removeListener('drain', done);
                        pending.response!.removeListener('close', done);
                        resolve();
                    };
                    pending.response!.once('drain', done);
                    pending.response!.once('close', done);
                });
            if (bytes.length && !pending.response.destroyed && pending.response.statusCode < 400)
                pending.onTransfer?.();
        } else if (['end', 'result', 'error'].includes(message.op)) {
            requests.delete(message.id!);
            clearTimeout(pending.timer);
            if (message.op === 'error') {
                pending.reject(
                    new PlaybackError(
                        message.code!,
                        message.message!,
                        message.status
                    )
                );
                return;
            }
            if (pending.response) {
                // Relative asset URLs stay on the receiving server; retain its scoped token.
                if (pending.playlist)
                    pending.response.end(
                        Buffer.concat(
                            pending.chunks!.map((b) => new Uint8Array(b))
                        )
                            .toString()
                            .replace(
                                /\?token=[a-f0-9]+/g,
                                `?token=${pending.response.locals.playbackToken}`
                            )
                    );
                else pending.response.end();
            }
            if (pending.op === 'create' || pending.op === 'update') {
                const result = message.payload as RemoteResults['update'];
                if (result?.revision) revision = result.revision;
                pending.resolve(result);
            } else pending.resolve(undefined);
        }
    });
    socket.once('secureConnect', () => {
        void peer
            .send({
                op: 'hello',
                payload: {
                    version: 1,
                    clientId: oblecto.config.federation.uuid
                }
            })
            .catch(failure);
    });
    try {
        await ready;
    } catch (error) {
        clearTimeout(timeout);
        socket.destroy();
        throw error;
    }
    const request = (
        op: string, payload: unknown, signal?: AbortSignal, response?: Response,
        onFirstByte?: () => void, onTransfer?: () => void
    ): Promise<unknown> => {
        let cancel: () => void;
        const work = new Promise<unknown>((resolve, reject) => {
            const id = randomUUID();
            const timer = setTimeout(() => {
                requests.delete(id);
                void peer.send({ op: 'cancel', id }).catch(() => {});
                reject(
                    new PlaybackError(
                        'REMOTE_TIMEOUT',
                        'Remote playback timed out',
                        504
                    )
                );
            }, 60000);
            requests.set(id, {
                op,
                resolve,
                reject,
                timer,
                response,
                onFirstByte,
                onTransfer
            });
            cancel = () => {
                if (requests.delete(id)) {
                    clearTimeout(timer);
                    void peer.send({ op: 'cancel', id }).catch(() => {});
                    // Closing a blocked HTTP writer also releases the frame
                    // reader's drain wait so it can process the next result.
                    if (response) {
                        response.destroy();
                        resolve(undefined);
                    } else reject(new PlaybackError('CANCELLED', 'Remote request cancelled', 499));
                }
            };
            signal?.addEventListener('abort', cancel, { once: true });
            response?.once('close', cancel);
            if (signal?.aborted === true || response?.destroyed === true) {
                cancel();
                return;
            }
            void peer
                .send({
                    op,
                    id,
                    payload
                })
                .catch((error) => {
                    clearTimeout(timer);
                    requests.delete(id);
                    reject(
                        error instanceof Error
                            ? error
                            : new Error('Federation write failed')
                    );
                });
        });
        return work.finally(() => {
            signal?.removeEventListener('abort', cancel);
            response?.removeListener('close', cancel);
        });
    };
    return {
        request<Op extends keyof RemoteResults>(op: Op, payload: unknown, signal?: AbortSignal) {
            return request(op, payload, signal) as Promise<RemoteResults[Op]>;
        },
        async serve(sessionId, asset, req, res, onFirstByte, signal, onTransfer) {
            res.locals.playbackToken = req.query?.token;
            await request(
                'serve',
                {
                    sessionId,
                    asset,
                    revision,
                    method: req.method,
                    range: req.headers.range
                },
                signal,
                res,
                onFirstByte,
                onTransfer
            );
        },
        close() {
            socket.destroy();
        }
    };
}
