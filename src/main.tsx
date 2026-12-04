import 'reflect-metadata';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router';

import App from './App.tsx';
import './index.css';
import { init } from './infra/init.ts';
import { ServicesProvider } from './components/state/ServicesProvider.tsx';
import { ToastProvider } from './components/common/Toast.tsx';
import SyncStallToast from './components/common/SyncStallToast.tsx';

// Render happens once boot settles (self row + session restore), but never is
// blocked by it: a failed boot must still leave the app usable offline.
void init()
  .catch(console.error)
  .finally(() =>
    ReactDOM.createRoot(document.getElementById('root')!).render(
      <React.StrictMode>
        <ServicesProvider>
          <ToastProvider>
            <SyncStallToast />
            <BrowserRouter>
              <App />
            </BrowserRouter>
          </ToastProvider>
        </ServicesProvider>
      </React.StrictMode>,
    ),
  );
