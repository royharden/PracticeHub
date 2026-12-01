import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';

import setup from '../test-support/staff-journey/throwaway-setup.js';

const admin = vi.hoisted(() => ({
  connect: vi.fn<() => Promise<void>>(),
  query: vi.fn<(sql: string) => Promise<void>>(),
  end: vi.fn<() => Promise<void>>(),
}));

vi.mock('pg', () => ({
  default: {
    Client: class {
      connect = admin.connect;
      query = admin.query;
      end = admin.end;
    },
  },
}));

describe('partial throwaway database setup', () => {
  const provide = vi.fn<TestProject['provide']>();
  const createError = new Error('second create failed');

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('PRACTICEHUB_DB_HOST', '127.0.0.1');
    vi.stubEnv('PRACTICEHUB_DB_PORT', '5432');
    vi.stubEnv('PRACTICEHUB_DB_NAME', undefined);
    admin.query.mockResolvedValueOnce(undefined).mockRejectedValueOnce(createError);
  });

  afterEach(() => vi.unstubAllEnvs());

  it('drops only the acknowledged copy and closes the client after the second create fails', async () => {
    await expect(setup({ provide })).rejects.toBe(createError);

    expect(provide).toHaveBeenCalledTimes(1);
    const [key, name] = provide.mock.calls[0] ?? [];
    expect(key).toBe('staffCopy');
    expect(name).toMatch(/^practicehub_tw_[0-9a-f]{20}$/);
    expect(admin.query.mock.calls).toEqual([
      ['CREATE DATABASE ' + name + ' TEMPLATE practicehub'],
      [expect.stringMatching(/^CREATE DATABASE practicehub_tw_[0-9a-f]{20} TEMPLATE practicehub$/)],
      ['DROP DATABASE ' + name],
    ]);
    expect(admin.query.mock.calls[1]).not.toEqual(admin.query.mock.calls[0]);
    expect(admin.end).toHaveBeenCalledTimes(1);
    expect(admin.query.mock.invocationCallOrder[2]).toBeLessThan(
      admin.end.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('retains the setup failure, named drop failure and disconnect failure together', async () => {
    const dropError = new Error('drop failed');
    const endError = new Error('end failed');
    admin.query.mockRejectedValueOnce(dropError);
    admin.end.mockRejectedValueOnce(endError);

    const result = await setup({ provide }).catch((error: unknown) => error);
    expect(result).toBeInstanceOf(AggregateError);
    const [preparation, cleanup] = (result as AggregateError).errors;
    expect(preparation).toBe(createError);
    expect(cleanup).toBeInstanceOf(AggregateError);
    const [drop, disconnect] = (cleanup as AggregateError).errors;
    expect(drop.message).toBe('Could not drop run-owned copy ' + provide.mock.calls[0]?.[1]);
    expect(drop.cause).toBe(dropError);
    expect(disconnect).toBe(endError);
  });
});
