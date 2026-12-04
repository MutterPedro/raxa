import React from 'react';
import { act, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ToastProvider } from '../../src/components/common/Toast';
import SyncStallToast from '../../src/components/common/SyncStallToast';
import { SYNC_FAILED_EVENT, SyncStalledRow } from '../../src/core/sync/syncFailedEvent';

const stall = (...rows: SyncStalledRow[]): void => {
  act(() => {
    window.dispatchEvent(new CustomEvent(SYNC_FAILED_EVENT, { detail: rows }));
  });
};

const renderToasts = () =>
  render(
    <ToastProvider>
      <SyncStallToast />
    </ToastProvider>,
  );

describe('SyncStallToast', () => {
  test('one stalled bill surfaces its own noun #unit', () => {
    renderToasts();

    stall({ kind: 'bill', id: 1 });

    expect(
      screen.getByText('Ainda não foi possível sincronizar sua fatura. Vamos tentar novamente.'),
    ).toBeInTheDocument();
  });

  test('several stalled rows of one kind use the plural noun #unit', () => {
    renderToasts();

    stall({ kind: 'expense', id: 1 }, { kind: 'expense', id: 2 });

    expect(
      screen.getByText('Ainda não foi possível sincronizar suas despesas. Vamos tentar novamente.'),
    ).toBeInTheDocument();
  });

  test('mixed kinds fall back to "alguns itens" #unit', () => {
    renderToasts();

    stall({ kind: 'bill', id: 1 }, { kind: 'contact', id: 2 });

    expect(
      screen.getByText('Ainda não foi possível sincronizar alguns itens. Vamos tentar novamente.'),
    ).toBeInTheDocument();
  });
});
