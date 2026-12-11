import React from 'react';
import { render, screen } from '@testing-library/react';

// Smoke test (replaces the Create React App placeholder): the whole app starts
// with NGO Hub's own login, and a visitor without a session gets the login page.
// The network is mocked: no session (refresh answers null), no API calls.
jest.mock('./services/API', () => ({
  __esModule: true,
  default: {
    get: jest.fn().mockRejectedValue(new Error('offline')),
    post: jest.fn().mockRejectedValue(new Error('offline')),
    patch: jest.fn().mockRejectedValue(new Error('offline')),
    delete: jest.fn().mockRejectedValue(new Error('offline')),
  },
  AxiosInterceptor: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('./services/auth/OwnAuth.service', () => ({
  requestLogin: jest.fn(),
  loginWithCode: jest.fn(),
  loginWithLink: jest.fn(),
  getTokenInfo: jest.fn(),
  resendToken: jest.fn(),
  refreshSession: jest.fn().mockResolvedValue(null),
  ensureAccessToken: jest.fn().mockResolvedValue(null),
  logout: jest.fn(),
  getInteraction: jest.fn(),
  finishInteraction: jest.fn(),
  abortInteraction: jest.fn(),
}));

test('starts and shows the login page to a visitor without a session', async () => {
  process.env.REACT_APP_OWN_AUTH = 'true';
  window.history.pushState({}, '', '/login');
  // Required after the env is set: the login mode is read when the app loads.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const App = require('./App').default;
  render(<App />);
  expect(await screen.findByLabelText('Adresa de e-mail')).toBeInTheDocument();
  // Loading the whole app (the require above) compiles it on a cold cache: well over the default 5 s on a busy machine.
}, 20000);
