import assert from 'node:assert/strict';
import { createServer, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { generateKeyPairSync } from 'node:crypto';
import { Server as SshServer } from 'ssh2';
import settingsRoutes from '../../src/submodules/REST/routes/v1/settings.js';
import { makeRes, makeServer } from '../helpers/routes.js';

describe('Seedbox login check', () => {
    const server = makeServer();
    settingsRoutes(server, {});
    const probe = server.handlers.get('POST /api/v1/settings/seedboxes/test');
    async function check(storageDriver: string, port: number, password: string) {
        const response = makeRes<{ success?: boolean; error?: string }>();
        await probe({ body: { storageDriver, storageDriverOptions: { host: '127.0.0.1', port, username: 'test', password } } }, response);
        return response;
    }

    it('reports an FTP login rejection and authenticates a fresh connection with the corrected password', async () => {
        const ftp = createServer(socket => {
            socket.write('220 Test server\r\n');
            createInterface({ input: socket }).on('line', command => {
                if (command.startsWith('USER ')) socket.write('331 Send password\r\n');
                else if (command.startsWith('PASS ')) socket.write(command === 'PASS correct' ? '230 Logged in\r\n' : '530 Login incorrect\r\n');
                else if (command === 'QUIT') socket.end('221 Goodbye\r\n');
                else socket.write('200 OK\r\n');
            });
        });
        await new Promise<void>(resolve => ftp.listen(0, '127.0.0.1', resolve));
        const { port } = ftp.address() as AddressInfo;
        try {
            const rejected = await check('ftp', port, 'wrong');
            assert.equal(rejected.statusCode, 422);
            assert.deepEqual(rejected.body, { error: 'Login rejected. Check the seedbox username and password.' });
            const accepted = await check('ftp', port, 'correct');
            assert.equal(accepted.statusCode, 200);
            assert.deepEqual(accepted.body, { success: true });
        } finally {
            await new Promise<void>(resolve => ftp.close(() => resolve()));
        }
    });

    it('reports an SFTP authentication rejection separately from an unreachable host', async () => {
        const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
        const ssh = new SshServer({ hostKeys: [key] }, client => {
            client.on('authentication', auth => auth.reject(['password']));
        });
        await new Promise<void>(resolve => ssh.listen(0, '127.0.0.1', resolve));
        const { port } = ssh.address() as AddressInfo;
        try {
            const rejected = await check('ssh', port, 'wrong');
            assert.equal(rejected.statusCode, 422);
            assert.match(rejected.body.error!, /Login rejected.*username and password/);
        } finally {
            await new Promise<void>(resolve => ssh.close(() => resolve()));
        }
        const unreachable = await check('ssh', port, 'wrong');
        assert.equal(unreachable.statusCode, 422);
        assert.match(unreachable.body.error!, /Could not connect/);
    });
});
