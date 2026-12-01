import * as Sentry from '@sentry/nestjs';
import { MailDeliveryError, MailService } from './mail.service';

vi.mock('@sentry/nestjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

const cfEnv = {
  MAIL_TRANSPORT: 'cloudflare',
  MAIL_FROM_ADDRESS: 'no-reply@suufr.com',
  CLOUDFLARE_ACCOUNT_ID: 'acc123',
  CLOUDFLARE_EMAIL_API_TOKEN: 'tok',
};

function create(env: Record<string, string>) {
  const config = { get: (key: string) => env[key] } as never;
  return new MailService(config);
}

function build(env: Record<string, string> = cfEnv) {
  const service = create(env);
  (service as unknown as { retryDelayMs: number }).retryDelayMs = 0;
  return service;
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const ok = () => json(200, {
  success: true,
  errors: [],
  result: { message_id: '<m@x>', delivered: ['a@b.c'], queued: [], permanent_bounces: [], suppressed_recipients: [] },
});
const fail = (status: number, code: number) => json(status, { success: false, errors: [{ code, message: `err ${code}` }], result: null });

const message = { to: 'a@b.c', subject: 's', html: '<p>h</p>', text: 't' };

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(Sentry.captureException).mockClear();
  vi.mocked(Sentry.captureMessage).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MailService 기동 검증', () => {
  it('MAIL_TRANSPORT 가 cloudflare·log 가 아니면 (예전 ses 포함) 기동하지 않는다', () => {
    expect(() => create({ ...cfEnv, MAIL_TRANSPORT: 'ses' })).toThrow(/MAIL_TRANSPORT/);
  });

  it.each(['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_EMAIL_API_TOKEN', 'MAIL_FROM_ADDRESS'])('cloudflare 인데 %s 가 비어 있으면 기동하지 않는다', (key) => {
    expect(() => create({ ...cfEnv, [key]: '' })).toThrow(key);
  });

  it('MAIL_TRANSPORT 가 비어 있으면 log 로 기동한다', async () => {
    const service = create({ MAIL_TRANSPORT: '' });
    await expect(service.sendOrThrow(message)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('MailService', () => {
  it('계정 엔드포인트로 토큰과 함께 발신자(이름 포함)·수신자·회신 주소·제목·본문을 보낸다', async () => {
    fetchMock.mockResolvedValue(ok());
    await build({ ...cfEnv, MAIL_FROM_NAME: '스프', MAIL_REPLY_TO: 'help@suufr.com' }).sendOrThrow(message);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc123/email/sending/send');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ 'Authorization': 'Bearer tok', 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({
      from: { address: 'no-reply@suufr.com', name: '스프' },
      to: 'a@b.c',
      reply_to: 'help@suufr.com',
      subject: 's',
      html: '<p>h</p>',
      text: 't',
    });
  });

  it('MAIL_FROM_NAME·MAIL_REPLY_TO 가 없으면 이름 없이 주소만 쓰고 회신 주소를 넣지 않는다', async () => {
    fetchMock.mockResolvedValue(ok());
    await build().sendOrThrow(message);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.from).toEqual({ address: 'no-reply@suufr.com' });
    expect(body).not.toHaveProperty('reply_to');
  });

  it('성공하면 한 번만 보내고 아무것도 던지지 않는다', async () => {
    fetchMock.mockResolvedValue(ok());
    await expect(build().sendOrThrow(message)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('200 이어도 success:false 면 실패다', async () => {
    fetchMock.mockResolvedValue(json(200, { success: false, errors: [{ code: 10002, message: 'x' }], result: null }));
    await expect(build().sendOrThrow(message)).rejects.toBeInstanceOf(MailDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('200 이어도 수신자가 영구 반송이면 재시도 없이 실패하고 경고로만 남긴다', async () => {
    fetchMock.mockResolvedValue(json(200, {
      success: true,
      errors: [],
      result: { message_id: '<m@x>', delivered: [], queued: [], permanent_bounces: ['a@b.c'], suppressed_recipients: [] },
    }));
    await expect(build().sendOrThrow(message)).rejects.toBeInstanceOf(MailDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith('메일 수신자 거부', expect.objectContaining({ level: 'warning' }));
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('수신거부 목록(10205)이면 재시도 없이 실패하고 경고로만 남긴다', async () => {
    fetchMock.mockResolvedValue(fail(400, 10205));
    await expect(build().sendOrThrow(message)).rejects.toBeInstanceOf(MailDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it.each([[503, 10100], [429, 10004]])('%i 다음 성공이면 한 번 더 보내 성공한다', async (status, code) => {
    fetchMock.mockResolvedValueOnce(fail(status, code)).mockResolvedValueOnce(ok());
    await expect(build().sendOrThrow(message)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('재시도도 실패하면 MailDeliveryError 이고 두 번까지만 보낸다', async () => {
    fetchMock.mockResolvedValue(fail(500, 10002));
    await expect(build().sendOrThrow(message)).rejects.toBeInstanceOf(MailDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it.each([[400, 10001], [401, 10101], [403, 10204], [409, 10206]])('%i 는 재시도하지 않는다', async (status, code) => {
    fetchMock.mockResolvedValue(fail(status, code));
    await expect(build().sendOrThrow(message)).rejects.toBeInstanceOf(MailDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('네트워크 오류·타임아웃은 한 번 재시도한다', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError')).mockResolvedValueOnce(ok());
    await expect(build().sendOrThrow(message)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('요청마다 타임아웃 signal 을 건다', async () => {
    fetchMock.mockResolvedValue(ok());
    await build().sendOrThrow(message);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('JSON 이 아닌 5xx 본문(엣지 HTML)에서도 MailDeliveryError 로 끝난다', async () => {
    fetchMock.mockImplementation(async () => new Response('<html>502</html>', { status: 502 }));
    await expect(build().sendOrThrow(message)).rejects.toBeInstanceOf(MailDeliveryError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('Sentry 로 가는 예외 메시지에 수신 주소를 싣지 않는다', async () => {
    fetchMock.mockResolvedValue(json(400, { success: false, errors: [{ code: 10001, message: 'bad to a@b.c' }], result: null }));
    await expect(build().sendOrThrow(message)).rejects.toBeInstanceOf(MailDeliveryError);
    const captured = vi.mocked(Sentry.captureException).mock.calls[0][0] as Error;
    expect(captured.message).not.toContain('a@b.c');
  });

  it('send: 실패를 삼킨다 (알림성 메일용)', async () => {
    fetchMock.mockRejectedValue(new Error('boom'));
    await expect(build().send(message)).resolves.toBeUndefined();
  });

  it('log 전송에서는 Cloudflare 를 호출하지 않고 성공한다', async () => {
    await expect(build({ MAIL_TRANSPORT: 'log' }).sendOrThrow(message)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
