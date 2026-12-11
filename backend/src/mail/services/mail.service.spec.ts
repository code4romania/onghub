import { Logger } from '@nestjs/common';
import { MailService } from './mail.service';

describe('MailService with MAIL_ALLOWLIST', () => {
  const make = (allowlist?: string) => {
    const queue = { add: jest.fn().mockResolvedValue({}) };
    const config = {
      get: (key: string) => (key === 'MAIL_ALLOWLIST' ? allowlist : undefined),
    };
    return { service: new MailService(queue as any, config as any), queue };
  };

  afterEach(() => jest.restoreAllMocks());

  it('drops a mail outside the list and never logs its subject (it can hold a login code)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { service, queue } = make('*@exemplu.ro');

    await service.sendEmail({
      to: 'cineva@altundeva.ro',
      subject: 'Codul tău de autentificare: 123456',
      template: 'login-code',
    });

    expect(queue.add).not.toHaveBeenCalled();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('login-code');
    expect(logged).toContain('Codul tău de autentificare: ••••••');
    expect(logged).not.toContain('123456');
  });

  it('keeps only the allowed recipients', async () => {
    const { service, queue } = make('*@exemplu.ro');

    await service.sendEmail({
      to: ['ana@exemplu.ro', 'cineva@altundeva.ro'],
      cc: 'cineva@altundeva.ro',
      subject: 'x',
    });

    expect(queue.add).toHaveBeenCalledWith(
      expect.objectContaining({ to: ['ana@exemplu.ro'], cc: undefined }),
    );
  });

  it('sends to everyone when unset', async () => {
    const { service, queue } = make(undefined);

    await service.sendEmail({ to: 'cineva@altundeva.ro', subject: 'x' });

    expect(queue.add).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'cineva@altundeva.ro' }),
    );
  });
});
