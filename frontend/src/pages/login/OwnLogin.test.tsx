import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../common/config/i18n';
import { AuthContext } from '../../contexts/AuthContext';
import * as service from '../../services/auth/OwnAuth.service';
import { OwnLoginForm, RESEND_COOLDOWN_SECONDS } from './OwnLogin';

jest.mock('../../components/Header/Header', () => () => null);
jest.mock('../../services/auth/OwnAuth.service', () => ({
  requestLogin: jest.fn(),
  loginWithCode: jest.fn(),
  loginWithLink: jest.fn(),
  getTokenInfo: jest.fn(),
  resendToken: jest.fn(),
  refreshSession: jest.fn(),
  ensureAccessToken: jest.fn(),
  logout: jest.fn(),
  getInteraction: jest.fn(),
  finishInteraction: jest.fn(),
  abortInteraction: jest.fn(),
}));
const mocked = service as jest.Mocked<typeof service>;

const renderForm = (props = {}, reloadSession = jest.fn().mockResolvedValue(undefined)) =>
  render(
    <I18nextProvider i18n={i18n}>
      <AuthContext.Provider value={{ reloadSession } as any}>
        <MemoryRouter initialEntries={['/login']}>
          <Routes>
            <Route path="/login" element={<OwnLoginForm {...props} />} />
            <Route path="/organization" element={<p>organization page</p>} />
            <Route path="/" element={<p>home page</p>} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>
    </I18nextProvider>,
  );

describe('OwnLoginForm', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    i18n.changeLanguage('ro');
  });

  it('email → code → session, then goes to the (safe) returnTo', async () => {
    mocked.requestLogin.mockResolvedValue({ maskedEmail: 'a•••@ong.ro' });
    mocked.loginWithCode.mockResolvedValue('token');
    const reloadSession = jest.fn().mockResolvedValue(undefined);
    renderForm({ returnTo: '/organization' }, reloadSession);

    await userEvent.type(screen.getByLabelText('Adresa de e-mail'), 'ana@ong.ro');
    await userEvent.click(screen.getByRole('button', { name: 'Trimite codul' }));
    expect(mocked.requestLogin).toHaveBeenCalledWith('ana@ong.ro', undefined);
    expect(await screen.findByText(/a•••@ong\.ro/)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Codul din e-mail'), '12a3456');
    await userEvent.click(screen.getByRole('button', { name: 'Autentifică-te' }));

    expect(mocked.loginWithCode).toHaveBeenCalledWith('ana@ong.ro', '123456');
    await waitFor(() => expect(reloadSession).toHaveBeenCalled());
    expect(await screen.findByText('organization page')).toBeInTheDocument();
  });

  it('never follows an external returnTo', async () => {
    mocked.requestLogin.mockResolvedValue({ maskedEmail: 'a•••@ong.ro' });
    mocked.loginWithCode.mockResolvedValue('token');
    renderForm({ returnTo: 'https://evil.test' });

    await userEvent.type(screen.getByLabelText('Adresa de e-mail'), 'ana@ong.ro');
    await userEvent.click(screen.getByRole('button', { name: 'Trimite codul' }));
    await userEvent.type(await screen.findByLabelText('Codul din e-mail'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Autentifică-te' }));
    expect(await screen.findByText('home page')).toBeInTheDocument();
  });

  it('shows the backend reason for a bad code and stays on the form', async () => {
    mocked.requestLogin.mockResolvedValue({ maskedEmail: 'a•••@ong.ro' });
    mocked.loginWithCode.mockRejectedValue({ response: { data: { code: 'AUTH_006' } } });
    renderForm();

    await userEvent.type(screen.getByLabelText('Adresa de e-mail'), 'ana@ong.ro');
    await userEvent.click(screen.getByRole('button', { name: 'Trimite codul' }));
    await userEvent.type(await screen.findByLabelText('Codul din e-mail'), '000000');
    await userEvent.click(screen.getByRole('button', { name: 'Autentifică-te' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Prea multe încercări greșite');
  });

  it('validates the email locally', async () => {
    renderForm();
    await userEvent.type(screen.getByLabelText('Adresa de e-mail'), 'not-an-email');
    await userEvent.click(screen.getByRole('button', { name: 'Trimite codul' }));
    expect(screen.getByRole('alert')).toHaveTextContent('adresă de e-mail validă');
    expect(mocked.requestLogin).not.toHaveBeenCalled();
  });

  it('the embedded form (interaction page) calls onLoggedIn instead of navigating', async () => {
    mocked.requestLogin.mockResolvedValue({ maskedEmail: 'a•••@ong.ro' });
    mocked.loginWithCode.mockResolvedValue('token');
    const onLoggedIn = jest.fn();
    renderForm({ onLoggedIn });

    await userEvent.type(screen.getByLabelText('Adresa de e-mail'), 'ana@ong.ro');
    await userEvent.click(screen.getByRole('button', { name: 'Trimite codul' }));
    await userEvent.type(await screen.findByLabelText('Codul din e-mail'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Autentifică-te' }));
    await waitFor(() => expect(onLoggedIn).toHaveBeenCalled());
  });

  it('send again: waits out the cooldown, clears the typed code and says the old codes stopped working', async () => {
    jest.useFakeTimers();
    try {
      mocked.requestLogin.mockResolvedValue({ maskedEmail: 'a•••@ong.ro' });
      renderForm();

      fireEvent.change(screen.getByLabelText('Adresa de e-mail'), {
        target: { value: 'ana@ong.ro' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Trimite codul' }));
      const codeInput = await screen.findByLabelText('Codul din e-mail');
      fireEvent.change(codeInput, { target: { value: '123' } });

      // Right after a code went out the backend would refuse another one (1 a minute).
      const waiting = screen.getByRole('button', {
        name: `Trimite din nou (${RESEND_COOLDOWN_SECONDS}s)`,
      });
      expect(waiting).toBeDisabled();

      for (let second = 0; second < RESEND_COOLDOWN_SECONDS; second++) {
        act(() => {
          jest.advanceTimersByTime(1000);
        });
      }
      const resend = screen.getByRole('button', { name: 'Trimite din nou' });
      expect(resend).toBeEnabled();

      fireEvent.click(resend);
      expect(await screen.findByRole('status')).toHaveTextContent(
        'Am trimis un cod nou la a•••@ong.ro. Codurile trimise înainte nu mai sunt valabile.',
      );
      expect(mocked.requestLogin).toHaveBeenCalledTimes(2);
      expect(screen.getByLabelText('Codul din e-mail')).toHaveValue('');
      expect(
        screen.getByRole('button', { name: `Trimite din nou (${RESEND_COOLDOWN_SECONDS}s)` }),
      ).toBeDisabled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('too many codes for the address: a live countdown in the message and on the button, then it can send again', async () => {
    jest.useFakeTimers();
    const tick = (seconds: number) => {
      for (let second = 0; second < seconds; second++) {
        act(() => {
          jest.advanceTimersByTime(1000);
        });
      }
    };
    try {
      mocked.requestLogin
        .mockRejectedValueOnce({
          response: { data: { code: 'AUTH_010', retryAfterSeconds: 65 } },
        })
        .mockResolvedValueOnce({ maskedEmail: 'a•••@ong.ro' });
      renderForm();

      fireEvent.change(screen.getByLabelText('Adresa de e-mail'), {
        target: { value: 'ana@ong.ro' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Trimite codul' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Ai cerut prea multe coduri pentru această adresă (cel mult 1 pe minut și 5 pe oră). Poți cere unul nou peste 1:05.',
      );
      expect(screen.getByRole('button', { name: 'Trimite codul (1:05)' })).toBeDisabled();

      tick(10);
      expect(screen.getByRole('alert')).toHaveTextContent('Poți cere unul nou peste 55s.');
      expect(screen.getByRole('button', { name: 'Trimite codul (55s)' })).toBeDisabled();

      tick(55);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Trimite codul' }));
      expect(await screen.findByLabelText('Codul din e-mail')).toBeInTheDocument();
      expect(mocked.requestLogin).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
