import { DatabaseError } from 'pg';
import { isConnectionLoss, RETRY_MIN_REMAINING_MS, withConnectionRetry } from '../../functions/http/connection-retry';
import { HttpError } from '../../functions/http/http-error';

/** A DatabaseError with a given SQLSTATE, as pg would raise it. */
function pgError(code: string): DatabaseError {
  const err = new DatabaseError('server text that must never be logged', 0, 'error');
  err.code = code;
  return err;
}

const connectionReset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
const plentyOfTime = (): number => 15_000;

describe('isConnectionLoss', () => {
  it.each(['57P01', '57P02', '57P03', '08006', '08003'])('treats SQLSTATE %s as connection loss', (code) => {
    expect(isConnectionLoss(pgError(code))).toBe(true);
  });

  it.each(['40P01', '40001', '55P03', '57014', '23505', 'SNU01'])('does not treat %s (contention or data) as connection loss', (code) => {
    expect(isConnectionLoss(pgError(code))).toBe(false);
  });

  it('recognizes a dead socket and a 503 caused by one', () => {
    expect(isConnectionLoss(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isConnectionLoss(connectionReset)).toBe(true);
    expect(isConnectionLoss(new HttpError('service_unavailable', pgError('57P01')))).toBe(true);
    expect(isConnectionLoss(new HttpError('service_unavailable', pgError('55P03')))).toBe(false);
    expect(isConnectionLoss(new TypeError('bug'))).toBe(false);
  });
});

describe('withConnectionRetry', () => {
  beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('retries exactly once after connection loss and returns the second result', async () => {
    const work = jest.fn().mockRejectedValueOnce(pgError('57P01')).mockResolvedValueOnce('ok');
    await expect(withConnectionRetry(work, plentyOfTime)).resolves.toBe('ok');
    expect(work).toHaveBeenCalledTimes(2);
  });

  it('gives up after one retry with a 503, never loops', async () => {
    const work = jest.fn().mockRejectedValue(connectionReset);
    await expect(withConnectionRetry(work, plentyOfTime)).rejects.toMatchObject({ code: 'service_unavailable' });
    expect(work).toHaveBeenCalledTimes(2);
  });

  it('returns a typed 503 without retrying when a full retry would outlive the Lambda (AR-16)', async () => {
    const work = jest.fn().mockRejectedValue(pgError('57P01'));
    await expect(withConnectionRetry(work, () => RETRY_MIN_REMAINING_MS - 1)).rejects.toMatchObject({ code: 'service_unavailable' });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('does not retry contention, authorization or bugs', async () => {
    for (const err of [new HttpError('service_unavailable', pgError('55P03')), new HttpError('forbidden'), new TypeError('bug')]) {
      const work = jest.fn().mockRejectedValue(err);
      await expect(withConnectionRetry(work, plentyOfTime)).rejects.toBe(err);
      expect(work).toHaveBeenCalledTimes(1);
    }
  });
});
