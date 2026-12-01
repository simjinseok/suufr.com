import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/nestjs';

/** 발송 실패. 사용자에게 보여줄 수 있는 실패라 better-auth 에러 매핑에서 503 으로 변환된다 */
export class MailDeliveryError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'MailDeliveryError';
  }
}

export type MailMessage = {
  to: string;
  subject: string;
  html: string;
  text: string;
};

type EmailAddress = { address: string; name?: string };

type CloudflareSendResponse = {
  success?: boolean;
  errors?: { code?: number; message?: string }[];
  result?: {
    permanent_bounces?: string[];
    suppressed_recipients?: string[];
  } | null;
};

const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
/** 사용자가 응답을 기다리는 요청 안에서 호출되므로 시도당 5초, 재시도 1회로 최악 10초 남짓 */
const ATTEMPT_TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 300;

/** 일시적 실패라 한 번 더 보내볼 만한 응답. 409(sending_not_ready)는 도메인 상태라 잠깐 뒤에도 같다 */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** 재시도 여부를 들고 다니는 내부 실패. 밖으로는 MailDeliveryError 로 감싸 나간다 */
class SendAttemptError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly rejectedRecipient = false) {
    super(message);
    this.name = 'SendAttemptError';
  }
}

/**
 * 인증/재설정 메일 발송.
 * MAIL_TRANSPORT=cloudflare → Cloudflare Email Service REST API. 발신 도메인은 Email Service 에 온보딩돼 있어야 한다.
 * MAIL_TRANSPORT=log (또는 비움) → 콘솔 출력 (로컬용).
 * 그 밖의 값이나 cloudflare 설정 누락은 기동 시 예외 — 오설정으로 조용히 log 로 떨어져 운영 메일이 끊기는 일을 막는다.
 *
 * - sendOrThrow: 사용자가 메일을 기다려야 하는 발송(인증코드·재설정코드). 실패하면 MailDeliveryError 를 던져
 *   호출자가 사용자에게 "보내지 못했다"고 알릴 수 있게 한다.
 * - send: 사용자가 기다리지 않는 알림성 발송. 실패는 로그·Sentry 로만 남기고 삼킨다.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transport: 'cloudflare' | 'log';
  private readonly from: EmailAddress;
  private readonly replyTo?: string;
  private readonly endpoint: string = '';
  private readonly apiToken: string = '';
  /** 테스트에서 0 으로 바꾼다 */
  private retryDelayMs = RETRY_DELAY_MS;

  constructor(private readonly config: ConfigService) {
    // Coolify 는 비운 변수를 빈 문자열로 넣으므로 ?? 가 아니라 || 로 판정한다
    const transport = this.config.get<string>('MAIL_TRANSPORT') || 'log';
    if (transport !== 'cloudflare' && transport !== 'log') {
      throw new Error(`MAIL_TRANSPORT 는 cloudflare 또는 log 여야 합니다 (현재: ${transport})`);
    }
    this.transport = transport;

    const address = this.config.get<string>('MAIL_FROM_ADDRESS') || '';
    const name = this.config.get<string>('MAIL_FROM_NAME') || undefined;
    this.from = { address: address || 'no-reply@localhost', ...(name ? { name } : {}) };
    this.replyTo = this.config.get<string>('MAIL_REPLY_TO') || undefined;

    if (this.transport === 'cloudflare') {
      const accountId = this.config.get<string>('CLOUDFLARE_ACCOUNT_ID') || '';
      const apiToken = this.config.get<string>('CLOUDFLARE_EMAIL_API_TOKEN') || '';
      const missing = [
        !accountId && 'CLOUDFLARE_ACCOUNT_ID',
        !apiToken && 'CLOUDFLARE_EMAIL_API_TOKEN',
        !address && 'MAIL_FROM_ADDRESS',
      ].filter(Boolean);
      if (missing.length > 0) {
        throw new Error(`MAIL_TRANSPORT=cloudflare 에 필요한 설정이 비어 있습니다: ${missing.join(', ')}`);
      }
      this.endpoint = `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(accountId)}/email/sending/send`;
      this.apiToken = apiToken;
    }
    else if (process.env.NODE_ENV === 'production') {
      this.logger.warn('MAIL_TRANSPORT 가 cloudflare 가 아닙니다 — 운영에서 인증 메일이 발송되지 않습니다');
    }
  }

  /** 실패를 던지지 않는다. 호출자는 void 로 호출한다. */
  async send(message: MailMessage): Promise<void> {
    try {
      await this.sendOrThrow(message);
    }
    catch {
      // sendOrThrow 가 이미 로그·Sentry 처리
    }
  }

  /** 실패하면 MailDeliveryError. 로그·Sentry 는 여기서 남긴다. */
  async sendOrThrow(message: MailMessage): Promise<void> {
    if (this.transport === 'log') {
      this.logger.log(`[mail:log] to=${message.to} subject=${message.subject}\n${message.text}`);
      return;
    }
    try {
      try {
        await this.attempt(message);
      }
      catch (error) {
        if (!(error instanceof SendAttemptError && error.retryable)) throw error;
        await new Promise(resolve => setTimeout(resolve, this.retryDelayMs));
        await this.attempt(message);
      }
    }
    catch (error) {
      this.logger.error(`메일 발송 실패 (to=${message.to}, subject=${message.subject})`, error instanceof Error ? error.stack : String(error));
      if (error instanceof SendAttemptError && error.rejectedRecipient) {
        // 수신 주소 문제(반송·수신거부 목록)라 장애가 아니다. 경고로만 남긴다
        Sentry.captureMessage('메일 수신자 거부', { level: 'warning', extra: { subject: message.subject, reason: error.message } });
      }
      else {
        Sentry.captureException(error, { extra: { subject: message.subject } });
      }
      throw new MailDeliveryError(`메일 발송 실패: ${message.subject}`, error);
    }
  }

  /** 한 번 보낸다. 실패는 SendAttemptError (Sentry 로 가므로 메시지에 수신 주소를 넣지 않는다) */
  private async attempt(message: MailMessage): Promise<void> {
    let response: Response;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${this.apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: this.from,
          to: message.to,
          ...(this.replyTo ? { reply_to: this.replyTo } : {}),
          subject: message.subject,
          html: message.html,
          text: message.text,
        }),
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
    }
    catch (error) {
      // 네트워크 오류·타임아웃
      throw new SendAttemptError(`Cloudflare 요청 실패: ${error instanceof Error ? error.name : 'unknown'}`, true);
    }

    // 엣지가 HTML 502 를 줄 수도 있으니 JSON 이 아니어도 죽지 않는다
    const body = await response.json().catch(() => null) as CloudflareSendResponse | null;
    const codes = body?.errors?.map(e => e.code).filter(code => code !== undefined).join(',') || '-';

    if (!response.ok || body?.success !== true) {
      if (body?.errors?.length) {
        // 오류 메시지 원문은 컨테이너 로그에만 (Sentry 로 보내는 메시지에는 코드만)
        this.logger.warn(`Cloudflare 발송 오류 응답: ${body.errors.map(e => `${e.code} ${e.message}`).join('; ')}`);
      }
      const suppressed = body?.errors?.some(e => e.code === 10205) ?? false;
      throw new SendAttemptError(
        suppressed ? 'recipient_suppressed' : `Cloudflare 발송 실패: status=${response.status} codes=${codes}`,
        isRetryableStatus(response.status),
        suppressed,
      );
    }

    // 수신자는 항상 한 명이라 반송·수신거부 목록에 들어가 있으면 그 메일은 가지 않은 것이다
    if (body.result?.permanent_bounces?.length) throw new SendAttemptError('permanent_bounce', false, true);
    if (body.result?.suppressed_recipients?.length) throw new SendAttemptError('recipient_suppressed', false, true);
  }
}
