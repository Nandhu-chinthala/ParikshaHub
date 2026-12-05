import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ApiError, examApi } from '../api';

interface Seat { allocated: boolean; seatNumber?: number; preferenceRank?: number; centre?: { name: string; address: string; district: string }; shift?: string; startsAt?: string; examDate?: string }
interface Card { status: 'NOT_ALLOCATED' | 'PENDING' | 'GENERATING' | 'READY' | 'FAILED'; version?: number; queuePosition?: number; queueLength?: number; qrToken?: string }
interface Verify { valid: boolean; reason?: string; version?: number; exam?: string; centre?: string; shift?: string }

/**
 * Candidate view of what the examination service decided: the seat and the admit card.
 * It only READS. The seat comes from the allocation worker; the PDF comes from the admit-card worker.
 */
export function SeatAndCard() {
  const seat = useQuery({
    queryKey: ['seat'],
    queryFn: async () => (await examApi<Seat>('/me/seat')).data,
    refetchInterval: (q) => (q.state.data?.allocated ? false : 3000), // poll until the allocation has run
    retry: false,
  });
  const card = useQuery({
    queryKey: ['card'],
    queryFn: async () => (await examApi<Card>('/me/admit-card')).data,
    refetchInterval: (q) => (q.state.data?.status === 'READY' ? false : 3000), // poll while it is being generated
    retry: false,
  });
  const [verify, setVerify] = useState<Verify | null>(null);
  const [dlError, setDlError] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState('');

  const download = async () => {
    setDlError('');
    try {
      const r = await examApi<{ url?: string; ready?: boolean }>('/me/admit-card/download');
      if (r.data.url) window.open(r.data.url, '_blank'); // short-lived signed link to the private object store
      else setDlError('Your admit card is not ready yet.');
    } catch (e) { setDlError((e as Error).message); }
  };
  const check = async () => {
    setVerify(null);
    setVerifyError('');
    if (!card.data?.qrToken) { setVerifyError('The QR code is not available yet. Please reload the page and try again.'); return; }
    setVerifying(true);
    try {
      const r = await examApi<Verify>(`/verify/${encodeURIComponent(card.data.qrToken)}`); // public endpoint, no personal data
      setVerify(r.data);
    } catch (e) {
      setVerifyError((e as Error).message);
    } finally {
      setVerifying(false);
    }
  };

  const err = seat.error as ApiError | null;
  return (
    <div className="card">
      <h2>Seat &amp; admit card</h2>
      {seat.isLoading && <p>Loading…</p>}
      {err && err.status !== 404 && <div className="err">{err.message}</div>}
      {err?.status === 404 && <div className="warn">The examination service has not received your application yet. Try again in a few seconds.</div>}
      {seat.data && !seat.data.allocated && <div className="warn">No seat yet. Seats are allocated by the exam administrator after applications close (this page refreshes by itself).</div>}
      {seat.data?.allocated && (
        <>
          <div className="ok">Seat allocated (your preference #{seat.data.preferenceRank}).</div>
          <table>
            <tbody>
              <tr><th>Centre</th><td>{seat.data.centre?.name} — {seat.data.centre?.address}, {seat.data.centre?.district}</td></tr>
              <tr><th>Shift</th><td>{seat.data.shift} (reporting {seat.data.startsAt ? new Date(seat.data.startsAt).toUTCString().slice(17, 22) : ''} UTC)</td></tr>
              <tr><th>Exam date</th><td>{seat.data.examDate ? new Date(seat.data.examDate).toISOString().slice(0, 10) : ''}</td></tr>
              <tr><th>Seat number</th><td>{seat.data.seatNumber}</td></tr>
            </tbody>
          </table>
        </>
      )}

      {seat.data?.allocated && card.data && (
        <>
          <h3>Admit card</h3>
          {card.data.status === 'PENDING' && <div className="warn">Your admit card is queued. Position {card.data.queuePosition} of {card.data.queueLength}. This page refreshes by itself.</div>}
          {card.data.status === 'GENERATING' && <div className="warn">Your admit card is being generated…</div>}
          {card.data.status === 'FAILED' && <div className="err">Generating your admit card failed. Please contact the helpdesk.</div>}
          {card.data.status === 'READY' && (
            <>
              <div className="ok">Admit card ready (version {card.data.version}).</div>
              <button className="primary" onClick={download}>Download admit card (PDF)</button>{' '}
              <button className="primary" onClick={check} disabled={verifying}>{verifying ? 'Checking…' : 'Check its QR code'}</button>
              {dlError && <div className="err">{dlError}</div>}
              {verifyError && <div className="err">{verifyError}</div>}
              {verify && (
                <div className={verify.valid ? 'ok' : 'err'}>
                  <strong>{verify.valid ? `VALID — ${verify.exam}, ${verify.centre}, shift ${verify.shift}` : `INVALID — ${verify.reason}`}</strong>
                  <br /><small>The verifier sees no personal data. A replaced or cancelled card shows as invalid.</small>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
