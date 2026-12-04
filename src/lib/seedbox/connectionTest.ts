import { createStorageDriver } from './Seedbox.js';
import type { SeedboxStorageDriverConfig } from './SeedboxImportDriver.js';

export function loginRejected(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    // FTP replies with 530. ssh2-sftp-client wraps ssh2's authentication error.
    return ('code' in error && error.code === 530) || /all configured authentication methods failed/i.test(error.message);
}

export const rejectedLoginMessage = 'Login rejected. Check the seedbox username and password.';

/** Open a fresh connection so an existing authenticated session cannot hide a bad password. */
export async function testConnection(protocol: string, options: SeedboxStorageDriverConfig): Promise<string | undefined> {
    const driver = createStorageDriver(protocol, options);
    let failure: string | undefined;
    try {
        await driver.setup();
    } catch (error) {
        failure = loginRejected(error) ? rejectedLoginMessage : 'Could not connect. Check the host, port and connection settings.';
    } finally {
        try {
            await driver.close();
        } catch {
            failure ??= 'Could not close the test connection.';
        }
    }
    return failure;
}
